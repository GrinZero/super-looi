impl VoiceAudio {
    pub(crate) fn from_data_dir(data: &std::path::Path) -> Result<Self, String> {
        let shared = Arc::new(Mutex::new(AudioBuffers::default()));
        let active_shared = Arc::new(Mutex::new(shared.clone()));
        let webrtc_tap = Arc::new(WebRtcAudioTap::new(active_shared.clone()));
        if let Ok(mut b) = shared.lock() {
            b.bind_webrtc_tap(&webrtc_tap);
        }
        let node_compat_files_dir = data.join("node-compat/files");
        Ok(Self {
            shared,
            active_shared: active_shared.clone(),
            aec_mode: Default::default(),
            native: None,
            capture: false,
            owns_session: false,
            kws_worker: None,
            gate_worker: None,
            fastpath_worker: None,
            fastpath_engine: Arc::new(fastpath::FastPathEngine::new()),
            kws_directory: data.join("kws"),
            node_compat_files_dir: node_compat_files_dir.clone(),
            wake_generation: 0,
            wake_doa_enabled: true,
            device_wake_doa_enabled: true,
            cascaded: CascadedSettings::default(),
            sense_voice: Arc::new(asr::SenseVoiceRunner::new()),
            system_tts: platform::SystemTts::new(active_shared),
            downloader: model_download::ModelDownloadManager::new(node_compat_files_dir),
            webrtc_tap,
            webrtc_started_audio: false,
        })
    }

    pub(crate) fn webrtc_tap(&self) -> Arc<WebRtcAudioTap> {
        self.webrtc_tap.clone()
    }

    pub(crate) fn ensure_webrtc_audio_started(&mut self) -> Result<(), String> {
        self.refresh_native();
        if self.native.is_some() && self.capture {
            return Ok(());
        }
        self.start(true)?;
        self.webrtc_started_audio = true;
        Ok(())
    }

    pub(crate) fn release_webrtc_audio_if_owned(&mut self) {
        if self.webrtc_started_audio {
            self.webrtc_started_audio = false;
            self.stop();
        }
    }

    pub(crate) fn prepare_wake_direct(
        &mut self,
        generation: u32,
    ) -> Result<Option<Option<PathBuf>>, String> {
        if self.wake_generation != generation {
            return Ok(None);
        }
        self.refresh_native();
        if self.native.is_some() && self.capture && self.kws_worker.is_some() {
            self.set_capture_mode("kws".into())?;
            return Ok(Some(None));
        }
        Ok(Some(Some(self.kws_directory.clone())))
    }

    pub(crate) fn finish_wake_direct(
        &mut self,
        generation: u32,
        resume_focus: bool,
        spotter: kws::KeywordSpotter,
    ) -> Result<bool, String> {
        if self.wake_generation != generation {
            return Ok(false);
        }
        self.refresh_native();
        if resume_focus {
            match self.wake_focus().as_str() {
                "waiting" => return Ok(false),
                "ready" => {}
                _ => {
                    let state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
                    return Err(format!("{}: {}", state.error_code, state.error));
                }
            }
            self.clear_streams();
            if let Err(error) = self.start_device_with_mode(true, true, CaptureMode::KwsStandby) {
                if error.starts_with("AUDIO_FOCUS_NOT_READY:") && !self.wake_focus().is_empty() {
                    return Ok(false);
                }
                return Err(error);
            }
        } else {
            self.stop();
            self.start_device_with_mode(true, false, CaptureMode::KwsStandby)?;
        }
        self.kws_worker = Some(KwsWorker::with_spotter(
            self.active_shared.clone(),
            spotter,
        )?);
        self.ensure_fastpath_worker()?;
        self.shared
            .lock()
            .map_err(|_| "Audio state unavailable")?
            .switch_mode(CaptureMode::KwsStandby);
        Ok(true)
    }

    pub(crate) fn ensure_fastpath_worker(&mut self) -> Result<(), String> {
        if self.fastpath_worker.is_none() {
            self.fastpath_worker = Some(FastPathWorker::start(
                self.active_shared.clone(),
                self.fastpath_engine.clone(),
                self.kws_directory.clone(),
            )?);
        }
        Ok(())
    }

    pub(crate) fn sense_voice_runner(&self) -> Arc<asr::SenseVoiceRunner> {
        self.sense_voice.clone()
    }

    pub(crate) fn begin_release_cascaded_direct(
        &mut self,
    ) -> Result<
        (
            Option<std::thread::JoinHandle<()>>,
            std::sync::mpsc::Receiver<()>,
        ),
        String,
    > {
        let mode = self
            .shared
            .lock()
            .map_err(|_| {
                "voice.models.release:ERR_LOCK_POISONED:Audio state unavailable".to_owned()
            })?
            .mode;
        if mode == CaptureMode::CascadedCall {
            return Err(
                "voice.models.release:ERR_VOICE_ACTIVE:Cascaded capture is active".to_owned(),
            );
        }
        self.sense_voice.cancel_all_pending();
        let unloaded = self.sense_voice.request_unload()?;
        let gate = self.gate_worker.take().map(|mut worker| {
            worker.stop(&self.shared);
            worker.thread
        });
        Ok((gate, unloaded))
    }

    pub(crate) fn kws_new_blocking(
        directory: &std::path::Path,
    ) -> Result<kws::KeywordSpotter, String> {
        kws::KeywordSpotter::new(directory)
    }
}

#[class]
impl VoiceAudio {
    /// Create an idle bridge; neither capture nor permission prompts begin here.
    pub fn new(sys: System) -> Result<Self, String> {
        let data = sys
            .data_dir
            .as_ref()
            .ok_or("Private app storage unavailable")?;
        for write in [true, false] {
            sys.access
                .authorize_file_with_paths(data, data, &sys.paths, write)
                .map_err(|_| "Wake model storage access denied")?;
        }
        let shared = Arc::new(Mutex::new(AudioBuffers::default()));
        let active_shared = Arc::new(Mutex::new(shared.clone()));
        let webrtc_tap = Arc::new(WebRtcAudioTap::new(active_shared.clone()));
        if let Ok(mut b) = shared.lock() {
            b.bind_webrtc_tap(&webrtc_tap);
        }
        let node_compat_files_dir = data.join("node-compat/files");
        Ok(Self {
            shared,
            active_shared: active_shared.clone(),
            aec_mode: Default::default(),
            native: None,
            capture: false,
            owns_session: false,
            kws_worker: None,
            gate_worker: None,
            fastpath_worker: None,
            fastpath_engine: Arc::new(fastpath::FastPathEngine::new()),
            kws_directory: data.join("kws"),
            node_compat_files_dir: node_compat_files_dir.clone(),
            wake_generation: 0,
            wake_doa_enabled: true,
            device_wake_doa_enabled: true,
            cascaded: CascadedSettings::default(),
            sense_voice: Arc::new(asr::SenseVoiceRunner::new()),
            system_tts: platform::SystemTts::new(active_shared),
            downloader: model_download::ModelDownloadManager::new(node_compat_files_dir),
            webrtc_tap,
            webrtc_started_audio: false,
        })
    }

    /// Select the mode for the next device start.
    pub fn set_aec_mode(&mut self, mode: String) -> Result<(), String> {
        self.aec_mode = aec::AecMode::parse(&mode)?;
        Ok(())
    }

    /// Enable or disable stereo ring-buffer DoA estimation during wake standby.
    pub fn set_wake_doa_enabled(&mut self, enabled: bool) {
        self.apply_wake_doa_enabled(enabled);
    }

    /// Consume the async DoA snapshot associated with `wake_seq`, if ready.
    pub fn take_wake_doa(&mut self, wake_seq: u32) -> Option<WakeDoaSnapshot> {
        self.take_wake_doa_inner(wake_seq)
    }

    /// Request microphone permission explicitly; poll status for the result.
    pub fn request_permission(&self) -> Result<String, String> {
        platform::request_permission()
    }

    /// Start output and optionally microphone capture after explicit user action.
    pub fn start(&mut self, capture: bool) -> Result<(), String> {
        self.stop();
        self.start_device(capture, false)?;
        if capture {
            self.ensure_fastpath_worker()?;
        }
        Ok(())
    }

    /// Queue bounded 24 kHz mono PCM16LE. A full queue fails with backpressure.
    pub fn enqueue(&mut self, pcm: Vec<u8>, sample_rate: u32) -> Result<(), String> {
        self.enqueue_with_flags(pcm, sample_rate, false, false)
    }

    /// Stop queued speech immediately when the user interrupts.
    pub fn clear_playback(&mut self) {
        if let Ok(mut buffers) = self.shared.lock() {
            buffers.clear_playback();
        }
        if let Some(native) = self.native.as_mut() {
            native.clear_playback();
        }
    }

    /// Reserve wake startup synchronously, before its async task is polled.
    pub fn begin_wake(&mut self) -> u32 {
        self.wake_generation = self.wake_generation.wrapping_add(1);
        self.wake_generation
    }

    /// Load the wake model off the engine thread, then start local capture.
    /// False means stop cancelled this preparation before capture began.
    pub async fn start_wake(
        this: Instance<Self>,
        generation: u32,
        resume_focus: Option<bool>,
    ) -> Result<bool, String> {
        let resume_focus = resume_focus == Some(true);
        if this.with(|audio| audio.wake_generation != generation) {
            return Ok(false);
        }
        let prepared = this.with_mut(|audio| -> Result<Option<PathBuf>, String> {
            audio.refresh_native();
            if audio.native.is_some() && audio.capture && audio.kws_worker.is_some() {
                audio.set_capture_mode("kws".into())?;
                return Ok(None);
            }
            Ok(Some(audio.kws_directory.clone()))
        })?;
        let Some(directory) = prepared else {
            return Ok(true);
        };
        let spotter = blocking(move || kws::KeywordSpotter::new(&directory))
            .await
            .map_err(|_| "Cannot load local wake model")??;
        if this.with(|audio| audio.wake_generation != generation) {
            let _ = blocking(move || {
                let _spotter = spotter;
            })
            .await;
            return Ok(false);
        }
        this.with_mut(|audio| {
            audio.refresh_native();
            if resume_focus {
                match audio.wake_focus().as_str() {
                    "waiting" => return Ok(false),
                    "ready" => {}
                    _ => {
                        let state = audio.shared.lock().map_err(|_| "Audio state unavailable")?;
                        return Err(format!("{}: {}", state.error_code, state.error));
                    }
                }
                audio.clear_streams();
                if let Err(error) =
                    audio.start_device_with_mode(true, true, CaptureMode::KwsStandby)
                {
                    if error.starts_with("AUDIO_FOCUS_NOT_READY:") && !audio.wake_focus().is_empty()
                    {
                        return Ok(false);
                    }
                    return Err(error);
                }
            } else {
                audio.stop();
                audio.start_device_with_mode(true, false, CaptureMode::KwsStandby)?;
            }
            audio.kws_worker = Some(KwsWorker::with_spotter(
                audio.active_shared.clone(),
                spotter,
            )?);
            audio.ensure_fastpath_worker()?;
            audio
                .shared
                .lock()
                .map_err(|_| "Audio state unavailable")?
                .switch_mode(CaptureMode::KwsStandby);
            Ok(true)
        })
    }

    /// Change local wake listening, realtime capture, or cascaded call gating without restarting devices.
    pub fn set_capture_mode(&mut self, mode: String) -> Result<(), String> {
        let next = match mode.as_str() {
            "kws" => CaptureMode::KwsStandby,
            "conversation" => CaptureMode::RealtimeCapture,
            "cascaded" => CaptureMode::CascadedCall,
            _ => return Err("Unsupported capture mode".into()),
        };
        if self.native.is_none() || !self.capture {
            self.stop();
            self.start_device_with_mode(true, false, next)?;
        } else {
            #[cfg(target_os = "ios")]
            {
                let want_stereo_doa = self.wake_doa_enabled && next == CaptureMode::KwsStandby;
                if self.aec_mode != aec::AecMode::System
                    && self.device_wake_doa_enabled != want_stereo_doa
                {
                    self.restart_device_for_mode(next)?;
                }
            }
            #[cfg(not(target_os = "ios"))]
            if next == CaptureMode::KwsStandby
                && self.aec_mode != aec::AecMode::System
                && self.device_wake_doa_enabled != self.wake_doa_enabled
            {
                self.restart_standby_device()?;
            }
        }
        // Clear stale queued events before spawning GateWorker so early gate_degraded events are preserved.
        {
            let mut state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            state.switch_mode(next);
        }
        if next == CaptureMode::KwsStandby && self.kws_worker.is_none() {
            self.kws_worker = Some(KwsWorker::start(
                self.active_shared.clone(),
                self.kws_directory.clone(),
            )?);
        }
        if next == CaptureMode::CascadedCall && self.gate_worker.is_none() {
            self.gate_worker = Some(GateWorker::start(
                self.active_shared.clone(),
                self.kws_directory.clone(),
                self.cascaded.clone(),
                self.sense_voice.clone(),
            )?);
        }
        self.ensure_fastpath_worker()?;
        Ok(())
    }

    /// Update cascaded VAD/turn thresholds, streaming ASR toggle, and local model directories.
    pub fn set_cascaded_config(&mut self, config_json: String) -> Result<(), String> {
        let input: CascadedConfigInput = serde_json::from_str(&config_json)
            .map_err(|e| format!("gate.config:ERR_INVALID_JSON:{e}"))?;
        let sense_voice_dir = input
            .sense_voice_dir
            .as_deref()
            .map(|dir| self.resolve_model_dir(dir))
            .transpose()?;
        let zipformer_dir = input
            .zipformer_dir
            .as_deref()
            .map(|dir| self.resolve_model_dir(dir))
            .transpose()?;
        if let Some(mode) = input.asr_mode.as_deref() {
            self.cascaded.gate.emit_wav = mode != "local";
        }
        if let Some(preset) = input.pause_preset.as_deref() {
            self.cascaded.gate.pause_preset = gate::PausePreset::from_str(preset);
        }
        if let Some(v) = input.vad_threshold_idle {
            self.cascaded.gate.vad_threshold_idle = v.clamp(0.05, 0.99);
        }
        if let Some(v) = input.vad_threshold_speaking {
            self.cascaded.gate.vad_threshold_speaking = v.clamp(0.05, 0.99);
        }
        if let Some(v) = input.settle_ms {
            self.cascaded.gate.settle_ms = v;
        }
        if let Some(v) = input.pre_roll_ms {
            self.cascaded.gate.pre_roll_ms = v;
        }
        if let Some(v) = input.streaming_enabled {
            self.cascaded.streaming_enabled = v;
        }
        if let Some(dir) = sense_voice_dir {
            self.sense_voice.set_model_dir(dir);
        }
        if let Some(dir) = zipformer_dir {
            self.cascaded.zipformer_dir = dir;
        }
        if let Some(worker) = &self.gate_worker {
            worker.update(&self.cascaded);
            if let Ok(state) = self.shared.lock() {
                state.gate_notify.notify_one();
            }
        }
        Ok(())
    }

    /// Set the linear playback gain (ducking) with an optional ramp duration in milliseconds.
    pub fn set_playback_gain(
        &mut self,
        gain_linear: f64,
        ramp_ms: Option<u32>,
    ) -> Result<(), String> {
        if !gain_linear.is_finite() || !(0.0..=2.0).contains(&gain_linear) {
            return Err("audio.duck:ERR_INVALID_GAIN:Gain must be finite in [0.0, 2.0]".into());
        }
        self.refresh_native();
        let Some(native) = self.native.as_mut() else {
            return Err("audio.duck:ERR_NOT_RUNNING:Voice audio is not running".into());
        };
        native.set_playback_gain(gain_linear, ramp_ms.unwrap_or(40))
    }

    /// Drain queued cascaded gate, streaming ASR, and system TTS events on the engine thread.
    pub fn drain_cascaded_events(&mut self) -> Vec<CascadedAudioEvent> {
        self.refresh_native();
        self.shared
            .lock()
            .map(|mut b| b.cascaded_events.drain(..).collect())
            .unwrap_or_default()
    }

    /// Batched cascaded tick poll: returns lightweight playback state and drains cascaded events
    /// in one lock acquisition without per-tick JNI/ObjC permission/route/AEC queries.
    pub fn poll_cascaded_tick(&mut self) -> CascadedTickSnapshot {
        self.refresh_native();
        let mut buffers = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        let state = if !buffers.error.is_empty() {
            "error"
        } else if self.native.is_some() {
            "running"
        } else {
            "idle"
        }
        .into();
        CascadedTickSnapshot {
            state,
            error: buffers.error.clone(),
            error_code: buffers.error_code.clone(),
            queued_playback_ms: buffers
                .pending_samples
                .saturating_sub(buffers.cue_pending_samples) as f64
                / 24.0,
            events: buffers.cascaded_events.drain(..).collect(),
        }
    }

    /// Run offline SenseVoice ASR on a WAV or mono PCM16LE buffer on a blocking worker thread.
    pub async fn transcribe_local(
        this: Instance<Self>,
        wav_or_pcm: Vec<u8>,
        sample_rate: u32,
    ) -> Result<String, String> {
        let runner = this.with(|audio| audio.sense_voice.clone());
        blocking(move || runner.transcribe(wav_or_pcm, sample_rate))
            .await
            .map_err(|_| asr::asr_error("ERR_THREAD_CANCELLED", "Local ASR task cancelled"))?
    }

    /// Await a zero-copy native local ASR job pre-dispatched by `GateWorker` under `utterance_id`.
    pub async fn await_local_asr(
        this: Instance<Self>,
        utterance_id: String,
    ) -> Result<String, String> {
        let runner = this.with(|audio| audio.sense_voice.clone());
        blocking(move || runner.await_utterance(&utterance_id))
            .await
            .map_err(|_| asr::asr_error("ERR_THREAD_CANCELLED", "Local ASR task cancelled"))?
    }

    /// Cancel a queued or abandoned native local ASR utterance to eliminate head-of-line blocking.
    pub fn cancel_local_asr(&self, utterance_id: String) {
        self.sense_voice.cancel_utterance(&utterance_id);
    }

    /// Preload the local SenseVoice recognizer in the background if a model directory is set.
    pub fn prewarm_local_asr(&self) {
        self.sense_voice.prewarm();
    }

    /// Release local cascaded recognizers and the neural gate while keeping wake capture available.
    pub async fn release_cascaded_model_memory(this: Instance<Self>) -> Result<(), String> {
        let (gate, unloaded) = this.with_mut(|audio| {
            let mode = audio
                .shared
                .lock()
                .map_err(|_| {
                    "voice.models.release:ERR_LOCK_POISONED:Audio state unavailable".to_owned()
                })?
                .mode;
            if mode == CaptureMode::CascadedCall {
                return Err(
                    "voice.models.release:ERR_VOICE_ACTIVE:Cascaded capture is active".to_owned(),
                );
            }
            audio.sense_voice.cancel_all_pending();
            let unloaded = audio.sense_voice.request_unload()?;
            let gate = audio.gate_worker.take().map(|mut worker| {
                worker.stop(&audio.shared);
                worker.thread
            });
            Ok((gate, unloaded))
        })?;
        blocking(move || {
            if let Some(thread) = gate {
                thread.join().map_err(|_| {
                    "voice.models.release:ERR_GATE_WORKER_PANICKED:Neural gate worker panicked"
                        .to_owned()
                })?;
            }
            unloaded.recv().map_err(|_| {
                asr::asr_error(
                    "ERR_WORKER_STOPPED",
                    "SenseVoice worker stopped during release",
                )
            })
        })
        .await
        .map_err(|_| {
            "voice.models.release:ERR_THREAD_CANCELLED:Model release task cancelled".to_owned()
        })?
    }

    /// Take and clear timing metrics (`modelLoadMs`, `decodeMs`, `audioMs`) from the last local ASR call.
    pub fn take_local_asr_metrics(&self) -> String {
        self.sense_voice.take_last_metrics_json()
    }

    /// Speak text using the platform system TTS engine, emitting progress and completion events.
    pub fn speak_system_tts(
        &mut self,
        utterance_id: String,
        text: String,
        lang: String,
    ) -> Result<(), String> {
        self.system_tts.speak(&utterance_id, &text, &lang)
    }

    /// Stop any active platform system TTS playback immediately.
    pub fn stop_system_tts(&mut self) {
        self.system_tts.stop();
        if let Ok(mut b) = self.shared.lock() {
            b.set_system_tts_speaking(false);
        }
    }

    /// Start streaming model download in the background with disk preflight, Range resume, and SHA-256 verification.
    pub fn start_model_download(&mut self, request_json: String) -> Result<(), String> {
        self.downloader.start_model_download(&request_json)
    }

    /// Poll live native model download progress, state, and stage-attributed error JSON for a model ID.
    pub fn poll_model_download(&self, model_id: String) -> String {
        self.downloader.poll_model_download(&model_id)
    }

    /// Cancel an active native model download and wait for background file handles to close cleanly.
    pub fn cancel_model_download(&mut self, model_id: String) -> Result<(), String> {
        self.downloader.cancel_model_download(&model_id)
    }

    /// Inspect installed model files and `.part` staging progress natively without reading file contents into JS.
    pub fn inspect_model_dir(&self, request_json: String) -> String {
        self.downloader.inspect_model_dir(&request_json)
    }

    /// Cancel any active download for the target model directory and remove both final and staging files.
    pub fn delete_model_dir(&mut self, virtual_dir: String) -> Result<(), String> {
        self.downloader.delete_model_dir(&virtual_dir)
    }

    /// Queue a non-interruptible audio cue without counting toward `queued_playback_ms` or capture suppression.
    pub fn enqueue_cue(&mut self, pcm: Vec<u8>, sample_rate: u32) -> Result<(), String> {
        self.enqueue_with_flags(pcm, sample_rate, true, false)
    }

    /// A short two-note cue through the existing 24 kHz output stream.
    pub fn play_ready_cue(&mut self) -> Result<(), String> {
        let pcm = cues::ready();
        {
            let mut state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            state.captured_samples += (state.partial.len() / 2) as u64;
            state.suppress_until_sample = state.captured_samples + 3200;
            state.capture.clear();
            state.partial.clear();
            state.abort_gate_pending_to_ring();
        }
        self.enqueue_with_flags(pcm, 24000, true, false)
    }

    /// Soft ascending chime for wake feedback without suppressing or clearing microphone capture.
    pub fn play_wake_soft_cue(&mut self) -> Result<(), String> {
        self.enqueue_with_flags(cues::wake_soft(), 24000, true, false)
    }

    /// Queue a short human-voice wake acknowledgement on the main 24 kHz AEC stream
    /// without clearing capture or inflating `queued_playback_ms`, while signaling
    /// `ai_speaking` to the cascaded neural gate until playback drains.
    pub fn play_wake_ack_pcm(&mut self, pcm: Vec<u8>, sample_rate: u32) -> Result<(), String> {
        self.enqueue_with_flags(pcm, sample_rate, true, true)
    }

    /// Tactile magnetic snap / undock cue through the 24 kHz output stream with KWS echo suppression.
    pub fn play_dock_cue(&mut self, docked: bool) -> Result<(), String> {
        let total_samples: usize = if docked { 3600 } else { 2640 };
        let pcm = cues::dock(docked, total_samples);
        let suppress_16k = ((total_samples as u64) * 16000 / 24000) + 1400;
        {
            let mut state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            state.suppress_until_sample = state
                .suppress_until_sample
                .max(state.captured_samples + suppress_16k);
            if state.mode == CaptureMode::KwsStandby {
                state.kws_queue.clear();
                state.kws_epoch = state.kws_epoch.wrapping_add(1);
                state.sync_wake_ring_flags();
            }
        }
        self.enqueue_cue(pcm, 24000)
    }

    /// Suppress capture and discard already queued microphone packets.
    pub fn set_muted(&self, muted: bool) {
        if let Ok(mut buffers) = self.shared.lock() {
            buffers.set_muted(muted);
        }
    }

    /// Hot-load a binary `.slfp` Fast-Path model (CRC32 + version validated Fail-Closed).
    pub fn set_fastpath_model(&mut self, bytes: Vec<u8>) -> Result<(), String> {
        self.fastpath_engine.set_model_bytes(&bytes)
    }

    /// Hot-compile dynamic entity/phoneme index off-audio-thread and swap atomically.
    pub fn push_fastpath_index(&mut self, index_json: String) -> Result<(), String> {
        self.fastpath_engine.push_index_json(&index_json)?;
        Ok(())
    }

    /// Enable or release the bounded (`<= 1000ms`) `FastPathHold` capture gate in `RealtimeCapture`.
    pub fn set_fastpath_hold(&mut self, enabled: bool) {
        if let Ok(mut buffers) = self.shared.lock() {
            buffers.set_fastpath_hold(enabled);
        }
    }

    /// Drain pending on-device Fast-Path decisions and `emergency_stop` events.
    pub fn drain_fastpath_events(&mut self) -> Vec<FastPathAudioEvent> {
        self.refresh_native();
        self.shared
            .lock()
            .map(|mut b| b.fastpath_events.drain(..).collect())
            .unwrap_or_default()
    }

    /// Slice 20ms mono 16kHz rewind packets starting from `from_sample_16k` out of the 16s `SharedWakeRing`.
    pub fn take_wake_rewind_packets(&mut self, from_sample_16k: u64) -> Vec<VoiceCapturePacket> {
        self.refresh_native();
        let wake_ring = self.shared.lock().map(|b| b.wake_ring.clone()).ok();
        let Some(ring) = wake_ring else {
            return Vec::new();
        };
        ring.take_mono_rewind_packets_20ms(from_sample_16k)
            .into_iter()
            .map(|(pcm, sample_16k)| VoiceCapturePacket {
                pcm,
                timestamp_ms: sample_16k as f64 / 16.0,
                sample_rate: pcm::CAPTURE_RATE,
            })
            .collect()
    }

    /// Drain at most 500 ms of captured data on the JS/engine thread.
    pub fn drain_capture(&mut self) -> Vec<VoiceCapturePacket> {
        self.refresh_native();
        self.shared
            .lock()
            .map(|mut b| {
                b.capture
                    .drain(..)
                    .map(|(pcm, timestamp)| VoiceCapturePacket {
                        pcm,
                        timestamp_ms: timestamp as f64 / 16.0,
                        sample_rate: pcm::CAPTURE_RATE,
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Poll native state; no audio thread invokes JavaScript callbacks.
    pub fn status(&mut self) -> VoiceAudioStatus {
        self.build_status()
    }

    /// Idempotently stop devices, release audio focus, and discard all audio.
    pub fn stop(&mut self) {
        self.wake_generation = self.wake_generation.wrapping_add(1);
        if let Some(mut worker) = self.fastpath_worker.take() {
            worker.stop(&self.shared, &self.active_shared);
        }
        self.clear_streams();
        self.release_owner();
    }
}
