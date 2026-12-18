//! `str0m` Sans-IO WebRTC media session host (`EmbodiedWebRtcHost`) with
//! hardware H.264 video, bidirectional Opus 48 kHz audio, and `"teleop"` DataChannel.

use std::{
    collections::VecDeque,
    net::{IpAddr, SocketAddr},
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use str0m::{
    Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcConfig,
    change::SdpOffer,
    channel::ChannelId,
    format::Codec,
    media::{Frequency, MediaKind, MediaTime, Mid},
    net::{Protocol, Receive},
};
use tokio::{
    net::UdpSocket,
    sync::{Mutex as AsyncMutex, Notify, mpsc, oneshot},
    task::JoinHandle,
};

use crate::{
    audio::WebRtcAudioTap,
    device_camera::{DeviceCameraHost, H264CameraStream, H264EncodedFrame, H264ErrorCallback},
};

use super::{
    codec::{OPUS_FRAME_SAMPLES_48K, OpusVoiceDecoder, OpusVoiceEncoder},
    lan_ip::{discover_local_ipv4s, select_destination_for_source},
};

const VIDEO_QUEUE_CAPACITY: usize = 4;
const EVENT_CHANNEL_CAPACITY: usize = 128;
const MIC_SYNC_CHANNEL_CAPACITY: usize = 32;
const DISCONNECT_GRACE_SECS: u64 = 5;

static ACTIVE_HOSTS: OnceLock<Mutex<Vec<Weak<EmbodiedWebRtcHost>>>> = OnceLock::new();

fn active_hosts() -> &'static Mutex<Vec<Weak<EmbodiedWebRtcHost>>> {
    ACTIVE_HOSTS.get_or_init(Default::default)
}

/// Immediately tears down all active WebRTC sessions when the app enters the background.
pub(crate) fn on_app_backgrounded() {
    let hosts: Vec<Arc<EmbodiedWebRtcHost>> = {
        let mut guard = active_hosts().lock().unwrap_or_else(|e| e.into_inner());
        let mut live = Vec::new();
        guard.retain(|w| {
            if let Some(h) = w.upgrade() {
                live.push(h);
                true
            } else {
                false
            }
        });
        live
    };
    for host in hosts {
        host.close_nonblocking("app_backgrounded");
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_facing(facing: Option<&str>) -> Result<String, String> {
    match facing.unwrap_or("front") {
        "front" => Ok("front".to_owned()),
        "back" => Ok("back".to_owned()),
        other => Err(format!(
            "[stage=webrtc.validate code=ERR_INVALID_CAMERA_FACING] Unsupported camera facing \"{other}\""
        )),
    }
}

fn normalize_dimension(dim: Option<i32>) -> i32 {
    match dim.unwrap_or(640) {
        d if d <= 320 => 320,
        d if d <= 640 => 640,
        _ => 1280,
    }
}

fn normalize_fps(fps: Option<i32>) -> i32 {
    fps.unwrap_or(30).clamp(1, 60)
}

fn answer_sdp_negotiated_h264(sdp: &str) -> bool {
    let mut in_video = false;
    let mut port_nonzero = false;
    let mut inactive = false;
    let mut has_h264 = false;

    for raw_line in sdp.lines() {
        let line = raw_line.trim();
        if let Some(rest) = line.strip_prefix("m=") {
            if in_video {
                break;
            }
            if let Some(video_rest) = rest.strip_prefix("video ") {
                in_video = true;
                let port = video_rest.split_whitespace().next().unwrap_or("0");
                port_nonzero = port != "0";
            }
            continue;
        }
        if !in_video {
            continue;
        }
        if line == "a=inactive" {
            inactive = true;
        } else if line.starts_with("a=rtpmap:") && line.to_ascii_lowercase().contains("h264/90000")
        {
            has_h264 = true;
        }
    }

    in_video && port_nonzero && !inactive && has_h264
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileWebRtcIceCandidate {
    pub candidate: String,
    pub sdp_mid: Option<String>,
    #[serde(rename = "sdpMLineIndex")]
    pub sdp_mline_index: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileWebRtcOfferParams {
    pub session_id: String,
    pub sdp: String,
    #[serde(default)]
    pub facing: Option<String>,
    #[serde(default)]
    pub max_dimension: Option<i32>,
    #[serde(default)]
    pub max_fps: Option<i32>,
    #[serde(default)]
    pub audio_receive: Option<bool>,
    #[serde(default)]
    pub audio_send: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileWebRtcAnswerResult {
    pub session_id: String,
    pub sdp: String,
    pub candidates: Vec<MobileWebRtcIceCandidate>,
    pub facing: String,
    pub max_dimension: i32,
    pub max_fps: i32,
    pub audio_receive: bool,
    pub audio_send: bool,
    pub video_codec: String,
    pub audio_codec: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileWebRtcIceParams {
    pub session_id: String,
    pub candidate: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub sdp_mid: Option<String>,
    #[serde(default, rename = "sdpMLineIndex")]
    #[allow(dead_code)]
    pub sdp_mline_index: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileWebRtcIceResult {
    pub accepted: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileWebRtcReconfigureParams {
    pub session_id: String,
    #[serde(default)]
    pub facing: Option<String>,
    #[serde(default)]
    pub max_dimension: Option<i32>,
    #[serde(default)]
    pub max_fps: Option<i32>,
    #[serde(default)]
    pub audio_receive: Option<bool>,
    #[serde(default)]
    pub audio_send: Option<bool>,
    #[serde(default)]
    pub request_keyframe: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileWebRtcCloseParams {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileWebRtcState {
    pub active: bool,
    pub session_id: Option<String>,
    pub state: String,
    pub facing: String,
    pub max_dimension: i32,
    pub max_fps: i32,
    pub audio_receive: bool,
    pub audio_send: bool,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub data_channel_open: bool,
    pub video_frames_sent: u64,
    #[serde(default)]
    pub video_write_errors: u64,
    #[serde(default)]
    pub video_encoder_errors: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_video_error: Option<String>,
    pub audio_frames_sent: u64,
    pub audio_frames_received: u64,
    pub updated_at_ms: u64,
}

impl Default for MobileWebRtcState {
    fn default() -> Self {
        Self {
            active: false,
            session_id: None,
            state: "idle".to_owned(),
            facing: "front".to_owned(),
            max_dimension: 640,
            max_fps: 30,
            audio_receive: true,
            audio_send: true,
            video_codec: None,
            audio_codec: None,
            data_channel_open: false,
            video_frames_sent: 0,
            video_write_errors: 0,
            video_encoder_errors: 0,
            last_video_error: None,
            audio_frames_sent: 0,
            audio_frames_received: 0,
            updated_at_ms: now_unix_ms(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum WebRtcEvent {
    #[serde(rename_all = "camelCase")]
    Ice {
        session_id: String,
        candidate: String,
        sdp_mid: Option<String>,
        #[serde(rename = "sdpMLineIndex")]
        sdp_mline_index: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    State {
        session_id: String,
        state: String,
        data_channel_open: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        updated_at_ms: u64,
    },
    #[serde(rename_all = "camelCase")]
    Teleop {
        session_id: String,
        payload_json: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        payload: Option<Value>,
    },
    #[serde(rename_all = "camelCase")]
    Closed {
        session_id: String,
        state: String,
        data_channel_open: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        updated_at_ms: u64,
    },
}

/// Bounded drop-oldest queue (`cap = 4`) for encoded H.264 Annex-B video frames so
/// real-time camera encoder callbacks never block and latency never builds up.
struct DropOldestVideoQueue {
    frames: Mutex<VecDeque<H264EncodedFrame>>,
    notify: Notify,
    closed: AtomicBool,
}

impl DropOldestVideoQueue {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            frames: Mutex::new(VecDeque::with_capacity(VIDEO_QUEUE_CAPACITY)),
            notify: Notify::new(),
            closed: AtomicBool::new(false),
        })
    }

    fn push(&self, frame: H264EncodedFrame) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        {
            let mut q = self.frames.lock().unwrap_or_else(|e| e.into_inner());
            if q.len() >= VIDEO_QUEUE_CAPACITY {
                // Drop oldest non-keyframe if possible, else drop oldest frame to stay real-time.
                if let Some(pos) = q.iter().position(|f| !f.is_keyframe) {
                    q.remove(pos);
                } else {
                    q.pop_front();
                }
            }
            q.push_back(frame);
        }
        self.notify.notify_one();
        true
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    async fn recv(&self) -> Option<H264EncodedFrame> {
        loop {
            {
                let mut q = self.frames.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(frame) = q.pop_front() {
                    return Some(frame);
                }
            }
            if self.closed.load(Ordering::Acquire) {
                return None;
            }
            self.notify.notified().await;
        }
    }
}

enum SessionCommand {
    AddIceCandidate {
        candidate: String,
        reply: oneshot::Sender<bool>,
    },
    Reconfigure {
        facing: Option<String>,
        max_dimension: Option<i32>,
        max_fps: Option<i32>,
        audio_receive: Option<bool>,
        audio_send: Option<bool>,
        request_keyframe: bool,
        reply: oneshot::Sender<Result<MobileWebRtcState, String>>,
    },
    SendTelemetry {
        payload_json: String,
    },
    Close {
        reason: String,
        reply: Option<oneshot::Sender<()>>,
    },
}

struct ActiveSessionHandle {
    session_id: String,
    cmd_tx: mpsc::Sender<SessionCommand>,
    events_rx: Arc<AsyncMutex<mpsc::Receiver<WebRtcEvent>>>,
    video_queue: Arc<DropOldestVideoQueue>,
    data_channel_open: Arc<AtomicBool>,
    #[cfg_attr(not(test), allow(dead_code))]
    keyframe_requests: Arc<AtomicU64>,
    task: Mutex<Option<JoinHandle<()>>>,
}

/// Thread-safe native WebRTC media engine host managing at most one active session.
fn record_video_encoder_error(
    state: &Mutex<MobileWebRtcState>,
    expected_session_id: &str,
    code: &str,
    reason: &str,
) {
    let formatted = format!("[stage=webrtc.video.encoder code={code}] {reason}");
    eprintln!("[webrtc][{expected_session_id}] {formatted}");
    let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
    if st.session_id.as_deref() == Some(expected_session_id) {
        st.video_encoder_errors = st.video_encoder_errors.saturating_add(1);
        st.last_video_error = Some(formatted);
        st.updated_at_ms = now_unix_ms();
    }
}

pub(crate) struct EmbodiedWebRtcHost {
    device_camera: Arc<DeviceCameraHost>,
    audio_tap: Arc<WebRtcAudioTap>,
    state: Arc<Mutex<MobileWebRtcState>>,
    active: Mutex<Option<Arc<ActiveSessionHandle>>>,
    last_events: Mutex<Option<(String, Arc<AsyncMutex<mpsc::Receiver<WebRtcEvent>>>)>>,
    include_loopback: bool,
}

impl EmbodiedWebRtcHost {
    pub(crate) fn new(
        device_camera: Arc<DeviceCameraHost>,
        audio_tap: Arc<WebRtcAudioTap>,
    ) -> Arc<Self> {
        Self::new_with_options(device_camera, audio_tap, cfg!(test))
    }

    pub(crate) fn new_with_options(
        device_camera: Arc<DeviceCameraHost>,
        audio_tap: Arc<WebRtcAudioTap>,
        include_loopback: bool,
    ) -> Arc<Self> {
        let host = Arc::new(Self {
            device_camera,
            audio_tap,
            state: Arc::new(Mutex::new(MobileWebRtcState::default())),
            active: Mutex::new(None),
            last_events: Mutex::new(None),
            include_loopback,
        });
        active_hosts()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(Arc::downgrade(&host));
        host
    }

    #[cfg(test)]
    pub(crate) fn record_test_video_encoder_error(
        &self,
        session_id: &str,
        code: &str,
        reason: &str,
    ) {
        record_video_encoder_error(&self.state, session_id, code, reason);
    }

    pub(crate) fn status(&self) -> MobileWebRtcState {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub(crate) fn send_telemetry(&self, session_id: Option<&str>, payload_json: String) -> bool {
        let handle = self
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let Some(handle) = handle else {
            return false;
        };
        if let Some(expected) = session_id.map(str::trim).filter(|s| !s.is_empty())
            && handle.session_id != expected
        {
            return false;
        }
        if !handle.data_channel_open.load(Ordering::Acquire) {
            return false;
        }
        handle
            .cmd_tx
            .try_send(SessionCommand::SendTelemetry { payload_json })
            .is_ok()
    }

    pub(crate) fn close_nonblocking(&self, reason: &str) {
        let prev = self.active.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(handle) = prev {
            if handle
                .cmd_tx
                .try_send(SessionCommand::Close {
                    reason: reason.to_owned(),
                    reply: None,
                })
                .is_err()
            {
                handle.video_queue.close();
            }
        } else {
            self.audio_tap.detach_capture();
        }
    }

    pub(crate) async fn close(
        &self,
        session_id: Option<String>,
        reason: Option<String>,
    ) -> MobileWebRtcState {
        let reason_str = reason
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("closed")
            .to_owned();

        let prev = {
            let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
            let matches = match (
                &*guard,
                session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
            ) {
                (Some(h), Some(expected)) => h.session_id == expected,
                (Some(_), None) => true,
                (None, _) => false,
            };
            if matches { guard.take() } else { None }
        };

        if let Some(handle) = prev {
            let (tx, rx) = oneshot::channel();
            if handle
                .cmd_tx
                .send(SessionCommand::Close {
                    reason: reason_str.clone(),
                    reply: Some(tx),
                })
                .await
                .is_err()
            {
                handle.video_queue.close();
            }
            let _ = tokio::time::timeout(Duration::from_secs(2), rx).await;
            let task = handle.task.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(join) = task {
                let _ = tokio::time::timeout(Duration::from_secs(2), join).await;
            }
        } else if session_id.is_none() {
            self.audio_tap.detach_capture();
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.active || st.state != "closed" {
                st.active = false;
                st.state = "closed".to_owned();
                st.data_channel_open = false;
                st.updated_at_ms = now_unix_ms();
            }
        }
        self.status()
    }

    pub(crate) async fn accept_offer(
        &self,
        params: MobileWebRtcOfferParams,
    ) -> Result<MobileWebRtcAnswerResult, String> {
        let session_id = params.session_id.trim().to_owned();
        if session_id.is_empty() {
            return Err(
                "[stage=webrtc.offer code=ERR_INVALID_SESSION_ID] sessionId must not be empty"
                    .to_owned(),
            );
        }
        if !crate::device_camera::is_app_active() {
            return Err(
                "[stage=webrtc.offer code=ERR_APP_BACKGROUNDED] Cannot start WebRTC while app is in background"
                    .to_owned(),
            );
        }
        let facing = normalize_facing(params.facing.as_deref())?;
        let max_dimension = normalize_dimension(params.max_dimension);
        let max_fps = normalize_fps(params.max_fps);
        let audio_receive = params.audio_receive.unwrap_or(true);
        let audio_send = params.audio_send.unwrap_or(true);

        // Shut down any previous active session cleanly before opening a new one.
        self.close(None, Some("replaced_by_new_offer".to_owned()))
            .await;

        // Parse browser SDP offer first before allocating sockets or camera hardware.
        let sdp_offer = SdpOffer::from_sdp_string(&params.sdp).map_err(|e| {
            format!("[stage=webrtc.offer code=ERR_INVALID_SDP] Invalid SDP offer: {e}")
        })?;

        // Bind a single wildcard UDP socket for ICE/DTLS/SRTP/SCTP.
        let socket = UdpSocket::bind("0.0.0.0:0").await.map_err(|e| {
            format!("[stage=webrtc.offer code=ERR_UDP_BIND] Failed to bind UDP socket: {e}")
        })?;
        let port = socket
            .local_addr()
            .map_err(|e| format!("[stage=webrtc.offer code=ERR_UDP_ADDR] {e}"))?
            .port();

        let local_ips = discover_local_ipv4s(self.include_loopback);
        let local_addrs: Vec<SocketAddr> = local_ips
            .into_iter()
            .map(|ip| SocketAddr::new(IpAddr::V4(ip), port))
            .collect();

        // Configure str0m with H.264 Constrained Baseline (42e01f / packetization-mode=1) + Opus 48 kHz.
        let mut cfg = RtcConfig::new().clear_codecs().enable_opus(true, false);
        cfg.codec_config()
            .add_h264(108.into(), Some(109.into()), true, 0x42e01f);
        cfg.codec_config()
            .add_h264(127.into(), Some(121.into()), true, 0x42001f);
        let mut rtc = cfg.build(Instant::now());

        let mut answer_candidates = Vec::new();
        for &addr in &local_addrs {
            if let Ok(cand) = Candidate::host(addr, "udp") {
                let sdp_cand = cand.to_sdp_string();
                rtc.add_local_candidate(cand);
                answer_candidates.push(MobileWebRtcIceCandidate {
                    candidate: sdp_cand,
                    sdp_mid: Some("0".to_owned()),
                    sdp_mline_index: Some(0),
                });
            }
        }

        let answer = rtc.sdp_api().accept_offer(sdp_offer).map_err(|e| {
            format!("[stage=webrtc.offer code=ERR_ACCEPT_OFFER] Failed to accept SDP offer: {e}")
        })?;
        let answer_sdp = answer.to_sdp_string();
        let h264_negotiated = answer_sdp_negotiated_h264(&answer_sdp);

        // Prepare bounded drop-oldest H.264 queue + open native hardware H.264 stream only when H.264 was negotiated.
        let video_queue = DropOldestVideoQueue::new();
        let camera_stream: Option<Arc<H264CameraStream>> = if h264_negotiated {
            let vq = video_queue.clone();
            let cb = Arc::new(move |frame: H264EncodedFrame| {
                vq.push(frame);
            });
            let state_for_enc_err = self.state.clone();
            let enc_session_id = session_id.clone();
            let err_cb: H264ErrorCallback = Arc::new(move |code: String, reason: String| {
                record_video_encoder_error(&state_for_enc_err, &enc_session_id, &code, &reason);
            });
            match self
                .device_camera
                .open_h264_stream(facing.clone(), max_dimension, max_fps, cb, err_cb)
                .await
            {
                Ok(stream) => Some(stream),
                Err(err) => {
                    #[cfg(any(target_os = "ios", target_os = "android"))]
                    {
                        return Err(err);
                    }
                    #[cfg(not(any(target_os = "ios", target_os = "android")))]
                    {
                        if err.contains("ERR_DEVICE_CAMERA_UNAVAILABLE") {
                            None
                        } else {
                            return Err(err);
                        }
                    }
                }
            }
        } else {
            None
        };

        // Initialize pure-Rust Opus encoder & decoder.
        let opus_encoder = OpusVoiceEncoder::new()?;
        let opus_decoder = OpusVoiceDecoder::new()?;

        // Attach post-AEC mic PCM tap (bounded sync channel -> async channel forwarder).
        let (mic_sync_tx, mic_sync_rx) =
            std::sync::mpsc::sync_channel::<Vec<i16>>(MIC_SYNC_CHANNEL_CAPACITY);
        let (mic_async_tx, mic_async_rx) = mpsc::channel::<Vec<i16>>(MIC_SYNC_CHANNEL_CAPACITY);
        self.audio_tap.attach_capture(mic_sync_tx);
        std::thread::Builder::new()
            .name(format!("looi-webrtc-mic-{session_id}"))
            .spawn(move || {
                while let Ok(chunk) = mic_sync_rx.recv() {
                    if mic_async_tx.try_send(chunk).is_err() && mic_async_tx.is_closed() {
                        break;
                    }
                }
            })
            .map_err(|e| format!("[stage=webrtc.offer code=ERR_MIC_THREAD] {e}"))?;

        let (cmd_tx, cmd_rx) = mpsc::channel::<SessionCommand>(64);
        let (event_tx, event_rx) = mpsc::channel::<WebRtcEvent>(EVENT_CHANNEL_CAPACITY);
        let events_rx = Arc::new(AsyncMutex::new(event_rx));
        let data_channel_open = Arc::new(AtomicBool::new(false));
        let keyframe_requests = Arc::new(AtomicU64::new(0));

        let now = now_unix_ms();
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            *st = MobileWebRtcState {
                active: true,
                session_id: Some(session_id.clone()),
                state: "connecting".to_owned(),
                facing: facing.clone(),
                max_dimension,
                max_fps,
                audio_receive,
                audio_send,
                video_codec: h264_negotiated.then(|| "H264".to_owned()),
                audio_codec: Some("opus".to_owned()),
                data_channel_open: false,
                video_frames_sent: 0,
                video_write_errors: 0,
                video_encoder_errors: 0,
                last_video_error: None,
                audio_frames_sent: 0,
                audio_frames_received: 0,
                updated_at_ms: now,
            };
        }

        let _ = event_tx.try_send(WebRtcEvent::State {
            session_id: session_id.clone(),
            state: "connecting".to_owned(),
            data_channel_open: false,
            reason: None,
            updated_at_ms: now,
        });
        for cand in &answer_candidates {
            let _ = event_tx.try_send(WebRtcEvent::Ice {
                session_id: session_id.clone(),
                candidate: cand.candidate.clone(),
                sdp_mid: cand.sdp_mid.clone(),
                sdp_mline_index: cand.sdp_mline_index,
            });
        }

        let loop_ctx = SessionLoopContext {
            session_id: session_id.clone(),
            rtc,
            socket,
            local_addrs,
            camera_stream,
            audio_tap: self.audio_tap.clone(),
            opus_encoder,
            opus_decoder,
            state: self.state.clone(),
            data_channel_open: data_channel_open.clone(),
            keyframe_requests: keyframe_requests.clone(),
            video_queue: video_queue.clone(),
            mic_rx: mic_async_rx,
            cmd_rx,
            event_tx,
            audio_receive,
            audio_send,
        };

        let join_handle = tokio::spawn(run_session_loop(loop_ctx));

        let active_handle = Arc::new(ActiveSessionHandle {
            session_id: session_id.clone(),
            cmd_tx,
            events_rx: events_rx.clone(),
            video_queue,
            data_channel_open,
            keyframe_requests,
            task: Mutex::new(Some(join_handle)),
        });
        *self.active.lock().unwrap_or_else(|e| e.into_inner()) = Some(active_handle);
        *self.last_events.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((session_id.clone(), events_rx));

        Ok(MobileWebRtcAnswerResult {
            session_id,
            sdp: answer_sdp,
            candidates: answer_candidates,
            facing,
            max_dimension,
            max_fps,
            audio_receive,
            audio_send,
            video_codec: if h264_negotiated {
                "H264".to_owned()
            } else {
                String::new()
            },
            audio_codec: "opus".to_owned(),
        })
    }

    pub(crate) async fn add_ice_candidate(
        &self,
        params: MobileWebRtcIceParams,
    ) -> Result<MobileWebRtcIceResult, String> {
        let handle = self
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| {
                "[stage=webrtc.ice code=ERR_NO_ACTIVE_SESSION] No active WebRTC session".to_owned()
            })?;
        if handle.session_id != params.session_id.trim() {
            return Err(format!(
                "[stage=webrtc.ice code=ERR_SESSION_MISMATCH] Unknown sessionId \"{}\"",
                params.session_id
            ));
        }
        let (tx, rx) = oneshot::channel();
        handle
            .cmd_tx
            .send(SessionCommand::AddIceCandidate {
                candidate: params.candidate,
                reply: tx,
            })
            .await
            .map_err(|_| {
                "[stage=webrtc.ice code=ERR_SESSION_CLOSED] WebRTC session loop stopped".to_owned()
            })?;
        let accepted = rx.await.unwrap_or(false);
        Ok(MobileWebRtcIceResult { accepted })
    }

    pub(crate) async fn reconfigure(
        &self,
        params: MobileWebRtcReconfigureParams,
    ) -> Result<MobileWebRtcState, String> {
        let handle = self
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| {
                "[stage=webrtc.reconfigure code=ERR_NO_ACTIVE_SESSION] No active WebRTC session"
                    .to_owned()
            })?;
        if handle.session_id != params.session_id.trim() {
            return Err(format!(
                "[stage=webrtc.reconfigure code=ERR_SESSION_MISMATCH] Unknown sessionId \"{}\"",
                params.session_id
            ));
        }
        if let Some(ref f) = params.facing {
            normalize_facing(Some(f.as_str()))?;
        }
        let (tx, rx) = oneshot::channel();
        handle
            .cmd_tx
            .send(SessionCommand::Reconfigure {
                facing: params.facing,
                max_dimension: params.max_dimension.map(|d| normalize_dimension(Some(d))),
                max_fps: params.max_fps.map(|f| normalize_fps(Some(f))),
                audio_receive: params.audio_receive,
                audio_send: params.audio_send,
                request_keyframe: params.request_keyframe.unwrap_or(false),
                reply: tx,
            })
            .await
            .map_err(|_| {
                "[stage=webrtc.reconfigure code=ERR_SESSION_CLOSED] WebRTC session loop stopped"
                    .to_owned()
            })?;
        rx.await.map_err(|_| {
            "[stage=webrtc.reconfigure code=ERR_SESSION_CLOSED] WebRTC reconfigure cancelled"
                .to_owned()
        })?
    }

    pub(crate) async fn next_event(
        &self,
        session_id: Option<String>,
        timeout_ms: u64,
    ) -> Option<WebRtcEvent> {
        let wanted = session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let rx_arc = {
            let active = self.active.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(h) = active.as_ref()
                && wanted.as_deref().is_none_or(|w| w == h.session_id)
            {
                Some(h.events_rx.clone())
            } else {
                drop(active);
                let last = self.last_events.lock().unwrap_or_else(|e| e.into_inner());
                match last.as_ref() {
                    Some((id, rx)) if wanted.as_deref().is_none_or(|w| w == id) => Some(rx.clone()),
                    _ => None,
                }
            }
        }?;

        let mut rx = rx_arc.lock().await;
        let wait = Duration::from_millis(timeout_ms.clamp(5, 5_000));
        match tokio::time::timeout(wait, rx.recv()).await {
            Ok(ev) => ev,
            Err(_) => None,
        }
    }

    #[cfg(test)]
    pub(crate) fn inject_test_h264_frame(&self, frame: H264EncodedFrame) -> bool {
        let handle = self
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        match handle {
            Some(h) => h.video_queue.push(frame),
            None => false,
        }
    }

    #[cfg(test)]
    pub(crate) fn keyframe_request_count(&self) -> u64 {
        let handle = self
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        match handle {
            Some(h) => h.keyframe_requests.load(Ordering::Acquire),
            None => 0,
        }
    }
}

struct SessionLoopContext {
    session_id: String,
    rtc: Rtc,
    socket: UdpSocket,
    local_addrs: Vec<SocketAddr>,
    camera_stream: Option<Arc<H264CameraStream>>,
    audio_tap: Arc<WebRtcAudioTap>,
    opus_encoder: OpusVoiceEncoder,
    opus_decoder: OpusVoiceDecoder,
    state: Arc<Mutex<MobileWebRtcState>>,
    data_channel_open: Arc<AtomicBool>,
    keyframe_requests: Arc<AtomicU64>,
    video_queue: Arc<DropOldestVideoQueue>,
    mic_rx: mpsc::Receiver<Vec<i16>>,
    cmd_rx: mpsc::Receiver<SessionCommand>,
    event_tx: mpsc::Sender<WebRtcEvent>,
    audio_receive: bool,
    audio_send: bool,
}

struct SessionRuntime {
    connected: bool,
    video_mid: Option<Mid>,
    audio_mid: Option<Mid>,
    teleop_cid: Option<ChannelId>,
    disconnected_since: Option<Instant>,
    close_reason: Option<String>,
    video_pts_base_us: Option<i64>,
    last_video_ts_90k: u64,
    audio_ts_48k: u64,
}

impl SessionRuntime {
    fn new() -> Self {
        Self {
            connected: false,
            video_mid: None,
            audio_mid: None,
            teleop_cid: None,
            disconnected_since: None,
            close_reason: None,
            video_pts_base_us: None,
            last_video_ts_90k: 0,
            audio_ts_48k: 0,
        }
    }
}

fn parse_remote_candidate(raw: &str) -> Result<Option<Candidate>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        // End-of-candidates trickle signal from browser.
        return Ok(None);
    }
    let normalized = trimmed.strip_prefix("a=").unwrap_or(trimmed);
    Candidate::from_sdp_string(normalized)
        .map(Some)
        .map_err(|e| e.to_string())
}

async fn drain_rtc(
    ctx: &mut SessionLoopContext,
    rt: &mut SessionRuntime,
) -> Result<Instant, String> {
    loop {
        match ctx.rtc.poll_output() {
            Ok(Output::Timeout(at)) => return Ok(at),
            Ok(Output::Transmit(tx)) => {
                let _ = ctx.socket.send_to(&tx.contents, tx.destination).await;
            }
            Ok(Output::Event(event)) => {
                handle_rtc_event(ctx, rt, event);
                if rt.close_reason.is_some() {
                    return Ok(Instant::now());
                }
            }
            Err(err) => {
                rt.close_reason = Some(format!("rtc_error:{err}"));
                return Err(err.to_string());
            }
        }
    }
}

fn handle_rtc_event(ctx: &mut SessionLoopContext, rt: &mut SessionRuntime, event: Event) {
    match event {
        Event::Connected => {
            rt.connected = true;
            rt.disconnected_since = None;
            let dc_open = ctx.data_channel_open.load(Ordering::Acquire);
            let ts = now_unix_ms();
            {
                let mut st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                st.state = "connected".to_owned();
                st.updated_at_ms = ts;
            }
            let _ = ctx.event_tx.try_send(WebRtcEvent::State {
                session_id: ctx.session_id.clone(),
                state: "connected".to_owned(),
                data_channel_open: dc_open,
                reason: None,
                updated_at_ms: ts,
            });
            if let Some(cam) = &ctx.camera_stream {
                cam.request_keyframe();
            }
        }
        Event::IceConnectionStateChange(ice_state) => match ice_state {
            IceConnectionState::Connected | IceConnectionState::Completed => {
                rt.disconnected_since = None;
                let changed = {
                    let mut st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                    if st.state != "connected" {
                        st.state = "connected".to_owned();
                        st.updated_at_ms = now_unix_ms();
                        true
                    } else {
                        false
                    }
                };
                if changed {
                    let dc_open = ctx.data_channel_open.load(Ordering::Acquire);
                    let _ = ctx.event_tx.try_send(WebRtcEvent::State {
                        session_id: ctx.session_id.clone(),
                        state: "connected".to_owned(),
                        data_channel_open: dc_open,
                        reason: None,
                        updated_at_ms: now_unix_ms(),
                    });
                }
            }
            IceConnectionState::Disconnected => {
                if rt.disconnected_since.is_none() {
                    rt.disconnected_since = Some(Instant::now());
                }
                let ts = now_unix_ms();
                let dc_open = ctx.data_channel_open.load(Ordering::Acquire);
                {
                    let mut st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.state = "connecting".to_owned();
                    st.updated_at_ms = ts;
                }
                let _ = ctx.event_tx.try_send(WebRtcEvent::State {
                    session_id: ctx.session_id.clone(),
                    state: "connecting".to_owned(),
                    data_channel_open: dc_open,
                    reason: Some("ice_disconnected".to_owned()),
                    updated_at_ms: ts,
                });
            }
            IceConnectionState::New | IceConnectionState::Checking => {}
        },
        Event::Closed => {
            rt.close_reason = Some("remote_closed".to_owned());
        }
        Event::MediaAdded(added) => match added.kind {
            MediaKind::Video => {
                rt.video_mid = Some(added.mid);
            }
            MediaKind::Audio => {
                rt.audio_mid = Some(added.mid);
            }
        },
        Event::KeyframeRequest(_) => {
            ctx.keyframe_requests.fetch_add(1, Ordering::AcqRel);
            if let Some(cam) = &ctx.camera_stream {
                cam.request_keyframe();
            }
        }
        Event::MediaData(data) => {
            if ctx.audio_send && Some(data.mid) == rt.audio_mid && !data.data.is_empty() {
                if let Ok(pcm_24k) = ctx.opus_decoder.decode_to_24k(&data.data)
                    && !pcm_24k.is_empty()
                {
                    let _ = ctx.audio_tap.push_playback_24k(&pcm_24k);
                    let mut st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.audio_frames_received = st.audio_frames_received.saturating_add(1);
                    st.updated_at_ms = now_unix_ms();
                }
            }
        }
        Event::ChannelOpen(cid, label) => {
            if label == "teleop" || rt.teleop_cid.is_none() {
                rt.teleop_cid = Some(cid);
                ctx.data_channel_open.store(true, Ordering::Release);
                let ts = now_unix_ms();
                let cur_state = {
                    let mut st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.data_channel_open = true;
                    st.updated_at_ms = ts;
                    st.state.clone()
                };
                let _ = ctx.event_tx.try_send(WebRtcEvent::State {
                    session_id: ctx.session_id.clone(),
                    state: cur_state,
                    data_channel_open: true,
                    reason: None,
                    updated_at_ms: ts,
                });
            }
        }
        Event::ChannelData(data) => {
            if Some(data.id) == rt.teleop_cid || !data.binary {
                if let Ok(text) = String::from_utf8(data.data) {
                    let parsed = serde_json::from_str::<Value>(&text).ok();
                    let _ = ctx.event_tx.try_send(WebRtcEvent::Teleop {
                        session_id: ctx.session_id.clone(),
                        payload_json: text,
                        payload: parsed,
                    });
                }
            }
        }
        Event::ChannelClose(cid) => {
            if Some(cid) == rt.teleop_cid {
                rt.teleop_cid = None;
                ctx.data_channel_open.store(false, Ordering::Release);
                let ts = now_unix_ms();
                let cur_state = {
                    let mut st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.data_channel_open = false;
                    st.updated_at_ms = ts;
                    st.state.clone()
                };
                let _ = ctx.event_tx.try_send(WebRtcEvent::State {
                    session_id: ctx.session_id.clone(),
                    state: cur_state,
                    data_channel_open: false,
                    reason: None,
                    updated_at_ms: ts,
                });
            }
        }
        _ => {}
    }
}

async fn run_session_loop(mut ctx: SessionLoopContext) {
    let mut rt = SessionRuntime::new();
    let mut udp_buf = vec![0u8; 2048];

    // Initial poll_output drain (satisfies str0m single-mutation invariant after accept_offer).
    let mut next_timeout = match drain_rtc(&mut ctx, &mut rt).await {
        Ok(t) => t,
        Err(_) => Instant::now(),
    };

    while rt.close_reason.is_none() && ctx.rtc.is_alive() {
        let sleep_deadline = {
            let now = Instant::now();
            let capped = next_timeout.min(now + Duration::from_millis(250));
            tokio::time::Instant::from_std(capped.max(now))
        };

        tokio::select! {
            _ = tokio::time::sleep_until(sleep_deadline) => {
                if let Some(since) = rt.disconnected_since
                    && since.elapsed() >= Duration::from_secs(DISCONNECT_GRACE_SECS)
                {
                    rt.close_reason = Some("ice_disconnected_timeout".to_owned());
                    break;
                }
                if ctx.rtc.handle_input(Input::Timeout(Instant::now())).is_err() {
                    rt.close_reason = Some("rtc_timeout_error".to_owned());
                    break;
                }
                match drain_rtc(&mut ctx, &mut rt).await {
                    Ok(t) => next_timeout = t,
                    Err(_) => break,
                }
            }
            recv = ctx.socket.recv_from(&mut udp_buf) => {
                match recv {
                    Ok((n, source)) if n > 0 => {
                        let destination = select_destination_for_source(source, &ctx.local_addrs);
                        if let Ok(contents) = udp_buf[..n].try_into() {
                            let input = Input::Receive(
                                Instant::now(),
                                Receive {
                                    proto: Protocol::Udp,
                                    source,
                                    destination,
                                    contents,
                                },
                            );
                            if ctx.rtc.handle_input(input).is_err() {
                                rt.close_reason = Some("rtc_receive_error".to_owned());
                                break;
                            }
                            match drain_rtc(&mut ctx, &mut rt).await {
                                Ok(t) => next_timeout = t,
                                Err(_) => break,
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(_) => {
                        rt.close_reason = Some("udp_recv_error".to_owned());
                        break;
                    }
                }
            }
            maybe_frame = ctx.video_queue.recv() => {
                let Some(frame) = maybe_frame else {
                    break;
                };
                if rt.connected
                    && let Some(video_mid) = rt.video_mid
                    && let Some(writer) = ctx.rtc.writer(video_mid)
                {
                    let h264_pt = writer
                        .payload_params()
                        .find(|p| p.spec().codec == Codec::H264)
                        .map(|p| p.pt());
                    if let Some(pt) = h264_pt {
                        let base_us = *rt.video_pts_base_us.get_or_insert(frame.pts_us);
                        let delta_us = (frame.pts_us - base_us).max(0) as u64;
                        let mut ts_90k = (delta_us * 90) / 1000;
                        if ts_90k <= rt.last_video_ts_90k && rt.last_video_ts_90k > 0 {
                            ts_90k = rt.last_video_ts_90k + 1;
                        }
                        rt.last_video_ts_90k = ts_90k;
                        match writer.write(
                            pt,
                            Instant::now(),
                            MediaTime::from_90khz(ts_90k),
                            frame.annex_b,
                        ) {
                            Ok(()) => {
                                let mut st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                                st.video_frames_sent = st.video_frames_sent.saturating_add(1);
                                st.updated_at_ms = now_unix_ms();
                            }
                            Err(err) => {
                                let detail = format!(
                                    "[stage=webrtc.video.write code=ERR_RTP_VIDEO_WRITE] Failed to write H.264 RTP frame: {err}"
                                );
                                eprintln!("[webrtc][{}] {detail}", ctx.session_id);
                                let mut st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                                st.video_write_errors = st.video_write_errors.saturating_add(1);
                                st.last_video_error = Some(detail);
                                st.updated_at_ms = now_unix_ms();
                            }
                        }
                        match drain_rtc(&mut ctx, &mut rt).await {
                            Ok(t) => next_timeout = t,
                            Err(_) => break,
                        }
                    }
                }
            }
            maybe_mic = ctx.mic_rx.recv() => {
                if let Some(pcm_16k) = maybe_mic {
                    if ctx.audio_receive && rt.connected && rt.audio_mid.is_some() {
                        let packets = ctx.opus_encoder.push_pcm_16k(&pcm_16k);
                        for packet in packets {
                            let Some(audio_mid) = rt.audio_mid else {
                                break;
                            };
                            if let Some(writer) = ctx.rtc.writer(audio_mid) {
                                let opus_pt = writer
                                    .payload_params()
                                    .find(|p| p.spec().codec == Codec::Opus)
                                    .map(|p| p.pt());
                                if let Some(pt) = opus_pt {
                                    let media_time =
                                        MediaTime::new(rt.audio_ts_48k, Frequency::FORTY_EIGHT_KHZ);
                                    rt.audio_ts_48k =
                                        rt.audio_ts_48k.saturating_add(OPUS_FRAME_SAMPLES_48K as u64);
                                    if writer.write(pt, Instant::now(), media_time, packet).is_ok() {
                                        let mut st =
                                            ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                                        st.audio_frames_sent =
                                            st.audio_frames_sent.saturating_add(1);
                                        st.updated_at_ms = now_unix_ms();
                                    }
                                    match drain_rtc(&mut ctx, &mut rt).await {
                                        Ok(t) => next_timeout = t,
                                        Err(_) => {
                                            rt.close_reason = Some("rtc_audio_write_error".to_owned());
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            maybe_cmd = ctx.cmd_rx.recv() => {
                let Some(cmd) = maybe_cmd else {
                    rt.close_reason = Some("channel_closed".to_owned());
                    break;
                };
                match cmd {
                    SessionCommand::AddIceCandidate { candidate, reply } => {
                        let accepted = match parse_remote_candidate(&candidate) {
                            Ok(Some(cand)) => {
                                ctx.rtc.add_remote_candidate(cand);
                                match drain_rtc(&mut ctx, &mut rt).await {
                                    Ok(t) => {
                                        next_timeout = t;
                                        true
                                    }
                                    Err(_) => false,
                                }
                            }
                            Ok(None) => true,
                            Err(_) => false,
                        };
                        let _ = reply.send(accepted);
                    }
                    SessionCommand::Reconfigure {
                        facing,
                        max_dimension,
                        max_fps,
                        audio_receive,
                        audio_send,
                        request_keyframe,
                        reply,
                    } => {
                        let (next_facing, next_dim, next_fps) = {
                            let st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                            (
                                facing.unwrap_or_else(|| st.facing.clone()),
                                max_dimension.unwrap_or(st.max_dimension),
                                max_fps.unwrap_or(st.max_fps),
                            )
                        };
                        if let Some(ar) = audio_receive {
                            ctx.audio_receive = ar;
                        }
                        if let Some(asend) = audio_send {
                            ctx.audio_send = asend;
                        }
                        let mut cam_result = Ok(());
                        if let Some(cam) = ctx.camera_stream.clone() {
                            let f = next_facing.clone();
                            cam_result = tokio::task::spawn_blocking(move || {
                                cam.reconfigure(&f, next_dim, next_fps)
                            })
                            .await
                            .unwrap_or_else(|e| Err(format!("Camera reconfigure join failed: {e}")));
                        }
                        if request_keyframe {
                            ctx.keyframe_requests.fetch_add(1, Ordering::AcqRel);
                            if let Some(cam) = &ctx.camera_stream {
                                cam.request_keyframe();
                            }
                        }
                        let res = cam_result.map(|()| {
                            let mut st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
                            st.facing = next_facing;
                            st.max_dimension = next_dim;
                            st.max_fps = next_fps;
                            st.audio_receive = ctx.audio_receive;
                            st.audio_send = ctx.audio_send;
                            st.updated_at_ms = now_unix_ms();
                            st.clone()
                        });
                        let _ = reply.send(res);
                    }
                    SessionCommand::SendTelemetry { payload_json } => {
                        if let Some(cid) = rt.teleop_cid
                            && let Some(mut ch) = ctx.rtc.channel(cid)
                        {
                            let _ = ch.write(false, payload_json.as_bytes());
                            match drain_rtc(&mut ctx, &mut rt).await {
                                Ok(t) => next_timeout = t,
                                Err(_) => break,
                            }
                        }
                    }
                    SessionCommand::Close { reason, reply } => {
                        rt.close_reason = Some(reason);
                        if let Some(r) = reply {
                            let _ = r.send(());
                        }
                        break;
                    }
                }
            }
        }
    }

    // Clean teardown: disconnect PeerConnection, stop native H.264 stream, detach audio tap.
    ctx.rtc.disconnect();
    ctx.video_queue.close();
    if let Some(cam) = ctx.camera_stream.take() {
        let _ = tokio::task::spawn_blocking(move || cam.close()).await;
    }
    ctx.audio_tap.detach_capture();
    ctx.data_channel_open.store(false, Ordering::Release);

    let reason = rt.close_reason.unwrap_or_else(|| "closed".to_owned());
    let ts = now_unix_ms();
    {
        let mut st = ctx.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.session_id.as_deref() == Some(ctx.session_id.as_str()) {
            st.active = false;
            st.state = "closed".to_owned();
            st.data_channel_open = false;
            st.updated_at_ms = ts;
        }
    }
    let _ = ctx.event_tx.try_send(WebRtcEvent::Closed {
        session_id: ctx.session_id,
        state: "closed".to_owned(),
        data_channel_open: false,
        reason: Some(reason),
        updated_at_ms: ts,
    });
}
