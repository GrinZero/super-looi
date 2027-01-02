impl VoiceAudio {
    fn resolve_model_dir(&self, raw: &str) -> Result<Option<PathBuf>, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        if trimmed != "/home" && !trimmed.starts_with("/home/") {
            return Ok(Some(PathBuf::from(trimmed)));
        }
        if trimmed.contains('\0') || trimmed.contains('\\') {
            return Err("gate.config:ERR_INVALID_PATH:Invalid sandbox model directory".into());
        }
        let mut rel = PathBuf::new();
        for component in Path::new(trimmed).components() {
            match component {
                Component::RootDir | Component::CurDir => {}
                Component::Normal(part) => rel.push(part),
                Component::ParentDir | Component::Prefix(_) => {
                    return Err("gate.config:ERR_INVALID_PATH:Path traversal '..' is not allowed in model directory".into());
                }
            }
        }
        Ok(Some(self.node_compat_files_dir.join(rel)))
    }

    fn clear_streams(&mut self) {
        self.webrtc_started_audio = false;
        self.webrtc_tap.set_playback_flusher(None);
        self.system_tts.stop();
        if let Some(mut worker) = self.kws_worker.take() {
            worker.stop(&self.shared);
        }
        if let Some(mut worker) = self.gate_worker.take() {
            worker.stop(&self.shared);
        }
        if let Some(mut worker) = self.fastpath_worker.take() {
            worker.stop(&self.shared, &self.active_shared);
        }
        self.sense_voice.cancel_all_pending();
        self.native.take();
        self.capture = false;
        if let Ok(mut buffers) = self.shared.lock() {
            let mut next = AudioBuffers {
                wake_doa_enabled: self.wake_doa_enabled,
                ..Default::default()
            };
            next.bind_webrtc_tap(&self.webrtc_tap);
            *buffers = next;
        }
    }

    fn wake_focus(&self) -> String {
        #[cfg(target_os = "android")]
        if self.owns_session {
            return platform::wake_focus();
        }
        String::new()
    }

    fn start_device(&mut self, capture: bool, resume_focus: bool) -> Result<(), String> {
        self.start_device_with_mode(capture, resume_focus, CaptureMode::RealtimeCapture)
    }

    fn start_device_with_mode(
        &mut self,
        capture: bool,
        resume_focus: bool,
        initial_mode: CaptureMode,
    ) -> Result<(), String> {
        if !resume_focus
            && AUDIO_OWNER
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
        {
            return Err("Another voice audio session is active".into());
        }
        self.owns_session = true;
        // Completion handlers from a stopped session retain its old buffers;
        // they can never decrement a subsequent session's playback counters.
        let old_shared = self.shared.clone();
        let mut init_buffers = AudioBuffers {
            wake_doa_enabled: self.wake_doa_enabled,
            ..Default::default()
        };
        init_buffers.bind_webrtc_tap(&self.webrtc_tap);
        init_buffers.switch_mode(initial_mode);
        self.shared = Arc::new(Mutex::new(init_buffers));
        if let Ok(mut active) = self.active_shared.lock() {
            *active = self.shared.clone();
        }
        if let Ok(mut prev) = old_shared.lock() {
            prev.retired = true;
            prev.kws_notify.notify_all();
            prev.gate_notify.notify_all();
            prev.fastpath_notify.notify_all();
        }
        #[cfg(target_os = "android")]
        let started =
            platform::Audio::start(self.shared.clone(), self.aec_mode, capture, resume_focus);
        #[cfg(not(target_os = "android"))]
        let started = platform::Audio::start(self.shared.clone(), self.aec_mode, capture);
        match started {
            Ok(native) => {
                self.webrtc_tap
                    .set_playback_flusher(native.playback_flusher());
                self.native = Some(native);
                self.capture = capture;
                #[cfg(target_os = "ios")]
                {
                    self.device_wake_doa_enabled =
                        self.wake_doa_enabled && initial_mode == CaptureMode::KwsStandby;
                }
                #[cfg(not(target_os = "ios"))]
                {
                    self.device_wake_doa_enabled = self.wake_doa_enabled;
                }
                Ok(())
            }
            Err(error) => {
                if let Ok(mut buffers) = self.shared.lock()
                    && buffers.error.is_empty()
                {
                    buffers.error = error.clone();
                }
                if !(resume_focus
                    && error.starts_with("AUDIO_FOCUS_NOT_READY:")
                    && !self.wake_focus().is_empty())
                {
                    self.release_owner();
                }
                Err(error)
            }
        }
    }

    pub(super) fn apply_wake_doa_enabled(&mut self, enabled: bool) {
        let changed = self.wake_doa_enabled != enabled;
        self.wake_doa_enabled = enabled;
        let (is_kws_standby, wake_ring) = if let Ok(mut buffers) = self.shared.lock() {
            buffers.wake_doa_enabled = enabled;
            if !enabled {
                buffers.detected_wake_doa = None;
                buffers.detected_wake_doa_seq = None;
            }
            buffers.sync_wake_ring_flags();
            (
                buffers.mode == CaptureMode::KwsStandby,
                Some(buffers.wake_ring.clone()),
            )
        } else {
            (false, None)
        };
        if !enabled && let Some(ring) = wake_ring {
            ring.clear();
        }
        if changed
            && is_kws_standby
            && self.native.is_some()
            && self.capture
            && self.aec_mode != aec::AecMode::System
            && self.device_wake_doa_enabled != enabled
        {
            let _ = self.restart_standby_device();
        }
    }

    pub(super) fn take_wake_doa_inner(&mut self, wake_seq: u32) -> Option<WakeDoaSnapshot> {
        let mut buffers = self.shared.lock().ok()?;
        if wake_seq == 0 || buffers.detected_wake_doa_seq == Some(wake_seq) {
            buffers.detected_wake_doa_seq.take();
            buffers.detected_wake_doa.take()
        } else {
            None
        }
    }

    pub(super) fn restart_standby_device(&mut self) -> Result<(), String> {
        self.restart_device_for_mode(CaptureMode::KwsStandby)
    }

    fn restart_device_for_mode(&mut self, target_mode: CaptureMode) -> Result<(), String> {
        let old_shared = self.shared.clone();
        self.native.take();
        let mut init_buffers = AudioBuffers {
            wake_doa_enabled: self.wake_doa_enabled,
            ..Default::default()
        };
        init_buffers.bind_webrtc_tap(&self.webrtc_tap);
        if let Ok(mut prev) = old_shared.lock() {
            init_buffers.preserve_wake_detection_from(&mut prev);
        }
        init_buffers.switch_mode(target_mode);
        self.shared = Arc::new(Mutex::new(init_buffers));
        if let Ok(mut active) = self.active_shared.lock() {
            *active = self.shared.clone();
        }
        if let Ok(mut prev) = old_shared.lock() {
            prev.retired = true;
            prev.kws_notify.notify_all();
            prev.gate_notify.notify_all();
            prev.fastpath_notify.notify_all();
        }
        #[cfg(target_os = "android")]
        let started = platform::Audio::start(self.shared.clone(), self.aec_mode, true, false);
        #[cfg(not(target_os = "android"))]
        let started = platform::Audio::start(self.shared.clone(), self.aec_mode, true);
        match started {
            Ok(native) => {
                self.webrtc_tap
                    .set_playback_flusher(native.playback_flusher());
                self.native = Some(native);
                self.capture = true;
                #[cfg(target_os = "ios")]
                {
                    self.device_wake_doa_enabled =
                        self.wake_doa_enabled && target_mode == CaptureMode::KwsStandby;
                }
                #[cfg(not(target_os = "ios"))]
                {
                    self.device_wake_doa_enabled = self.wake_doa_enabled;
                }
                Ok(())
            }
            Err(error) => {
                self.capture = false;
                if let Ok(mut buffers) = self.shared.lock() {
                    if buffers.error.is_empty() {
                        buffers.error = error.clone();
                    }
                    buffers.sync_wake_ring_flags();
                }
                if let Some(mut worker) = self.kws_worker.take() {
                    worker.stop(&self.shared);
                }
                if let Some(mut worker) = self.gate_worker.take() {
                    worker.stop(&self.shared);
                }
                self.release_owner();
                Err(error)
            }
        }
    }

    fn refresh_native(&mut self) {
        if let Some(native) = self.native.as_mut() {
            native.refresh();
        }
        if self.native.is_some()
            && self
                .shared
                .lock()
                .is_ok_and(|state| !state.error.is_empty())
        {
            self.native.take();
            self.capture = false;
            if let Some(mut worker) = self.kws_worker.take() {
                worker.stop(&self.shared);
            }
            if let Some(mut worker) = self.gate_worker.take() {
                worker.stop(&self.shared);
            }
            if let Some(mut worker) = self.fastpath_worker.take() {
                worker.stop(&self.shared, &self.active_shared);
            }
            self.sense_voice.cancel_all_pending();
        }
        if self.native.is_none() && self.owns_session && self.wake_focus().is_empty() {
            #[cfg(target_os = "android")]
            platform::report_focus_end(&self.shared);
            self.release_owner();
        }
    }
    fn release_owner(&mut self) {
        if self.owns_session {
            #[cfg(target_os = "android")]
            platform::release_focus();
            AUDIO_OWNER.store(false, Ordering::Release);
            self.owns_session = false;
        }
    }
}
impl Drop for VoiceAudio {
    fn drop(&mut self) {
        self.stop();
    }
}
