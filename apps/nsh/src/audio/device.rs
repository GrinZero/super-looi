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
        self.system_tts.stop();
        if let Some(mut worker) = self.kws_worker.take() {
            worker.stop(&self.shared);
        }
        if let Some(mut worker) = self.gate_worker.take() {
            worker.stop(&self.shared);
        }
        self.native.take();
        self.capture = false;
        if let Ok(mut buffers) = self.shared.lock() {
            let mut next = AudioBuffers::default();
            next.wake_doa_enabled = self.wake_doa_enabled;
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
        let mut init_buffers = AudioBuffers::default();
        init_buffers.wake_doa_enabled = self.wake_doa_enabled;
        self.shared = Arc::new(Mutex::new(init_buffers));
        if let Ok(mut active) = self.active_shared.lock() {
            *active = self.shared.clone();
        }
        #[cfg(target_os = "android")]
        let started =
            platform::Audio::start(self.shared.clone(), self.aec_mode, capture, resume_focus);
        #[cfg(not(target_os = "android"))]
        let started = platform::Audio::start(self.shared.clone(), self.aec_mode, capture);
        match started {
            Ok(native) => {
                self.native = Some(native);
                self.capture = capture;
                Ok(())
            }
            Err(error) => {
                if let Ok(mut buffers) = self.shared.lock() {
                    if buffers.error.is_empty() {
                        buffers.error = error.clone();
                    }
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
