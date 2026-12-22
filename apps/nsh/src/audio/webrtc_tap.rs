//! Thread-safe bidirectional audio tap bridging `VoiceAudio` (16 kHz post-AEC capture
//! and 24 kHz AEC-referenced playback) with the native WebRTC media session.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc::SyncSender,
};

use super::{SharedAudio, pcm};

pub(crate) type PlaybackFlusher = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;

/// Shared handle owned by both `VoiceAudio` and `EmbodiedWebRtcHost`.
///
/// - Capture side: when attached, `AudioBuffers::captured` copies post-AEC 16 kHz mono
///   PCM16 frames non-blockingly (`try_send`) to the WebRTC encoder channel. When detached,
///   an atomic fast-path (`capture_active == false`) adds zero lock overhead.
/// - Playback side: `push_playback_24k` appends decoded 24 kHz mono PCM16 frames directly
///   into `AudioBuffers::playback` (feeding AEC3 render reference automatically on both
///   iOS and Android) and triggers the platform playback flusher on push-driven outputs (iOS).
pub(crate) struct WebRtcAudioTap {
    active_shared: Arc<Mutex<SharedAudio>>,
    capture_tx: Arc<Mutex<Option<SyncSender<Vec<i16>>>>>,
    capture_active: Arc<AtomicBool>,
    playback_flusher: Arc<Mutex<Option<PlaybackFlusher>>>,
}

impl WebRtcAudioTap {
    pub(super) fn new(active_shared: Arc<Mutex<SharedAudio>>) -> Self {
        Self {
            active_shared,
            capture_tx: Arc::new(Mutex::new(None)),
            capture_active: Arc::new(AtomicBool::new(false)),
            playback_flusher: Arc::new(Mutex::new(None)),
        }
    }

    #[cfg(test)]
    pub(crate) fn standalone_for_test() -> Self {
        let shared = Arc::new(Mutex::new(super::AudioBuffers::default()));
        let active_shared = Arc::new(Mutex::new(shared.clone()));
        let tap = Self::new(active_shared);
        if let Ok(mut b) = shared.lock() {
            b.bind_webrtc_tap(&tap);
        }
        tap
    }

    pub(super) fn capture_tx_slot(&self) -> Arc<Mutex<Option<SyncSender<Vec<i16>>>>> {
        self.capture_tx.clone()
    }

    pub(super) fn capture_active_flag(&self) -> Arc<AtomicBool> {
        self.capture_active.clone()
    }

    pub(super) fn set_playback_flusher(&self, flusher: Option<PlaybackFlusher>) {
        if let Ok(mut guard) = self.playback_flusher.lock() {
            *guard = flusher;
        }
    }

    /// Attach a bounded sender to receive post-AEC 16 kHz mono PCM16 chunks.
    pub(crate) fn attach_capture(&self, tx: SyncSender<Vec<i16>>) {
        if let Ok(mut guard) = self.capture_tx.lock() {
            *guard = Some(tx);
            self.capture_active.store(true, Ordering::Release);
        }
    }

    /// Detach the active capture sender immediately.
    pub(crate) fn detach_capture(&self) {
        self.capture_active.store(false, Ordering::Release);
        if let Ok(mut guard) = self.capture_tx.lock() {
            *guard = None;
        }
    }

    /// Push decoded remote talkback audio (24 kHz mono PCM16) into the active
    /// `AudioBuffers` playback queue and wake the platform output flusher if needed.
    pub(crate) fn push_playback_24k(&self, samples: &[i16]) -> Result<(), String> {
        if samples.is_empty() {
            return Ok(());
        }
        let shared = self
            .active_shared
            .lock()
            .map_err(|_| "Audio active buffer unavailable".to_owned())?
            .clone();
        {
            let mut buffers = shared
                .lock()
                .map_err(|_| "Audio buffer lock poisoned".to_owned())?;
            if !buffers.error.is_empty() {
                return Err(buffers.error.clone());
            }
            if buffers.pending_samples + samples.len() > pcm::MAX_PLAYBACK_SAMPLES {
                // Real-time talkback drops excess packets instead of failing the session.
                return Ok(());
            }
            buffers.playback.extend(samples.iter().copied());
            buffers.pending_samples += samples.len();
            buffers.note_playback_enqueued(false, false);
            buffers.sync_wake_ring_flags();
        }
        let flusher = self
            .playback_flusher
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        if let Some(flush) = flusher {
            let _ = flush();
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn push_test_capture_16k(&self, samples: &[i16]) {
        let Ok(shared_guard) = self.active_shared.lock() else {
            return;
        };
        let shared = shared_guard.clone();
        drop(shared_guard);
        let mut bytes = Vec::with_capacity(samples.len() * 2);
        for &s in samples {
            bytes.extend_from_slice(&s.to_le_bytes());
        }
        if let Ok(mut buffers) = shared.lock() {
            buffers.captured(&bytes);
        }
    }

    #[cfg(test)]
    pub(crate) fn drain_test_playback_24k(&self) -> Vec<i16> {
        let Ok(shared_guard) = self.active_shared.lock() else {
            return Vec::new();
        };
        let shared = shared_guard.clone();
        drop(shared_guard);
        let Ok(mut buffers) = shared.lock() else {
            return Vec::new();
        };
        let drained: Vec<i16> = buffers.playback.drain(..).collect();
        buffers.pending_samples = buffers.pending_samples.saturating_sub(drained.len());
        buffers.sync_wake_ring_flags();
        drained
    }
}
