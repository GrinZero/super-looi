type GateSettingsState = (gate::GateConfig, bool, Option<PathBuf>, u64);

struct GateWorker {
    thread: std::thread::JoinHandle<()>,
    stop: Arc<AtomicBool>,
    cfg_ver: Arc<AtomicU64>,
    settings: Arc<Mutex<GateSettingsState>>,
}

type StreamingFactory =
    Box<dyn FnMut(&Path, Arc<Mutex<SharedAudio>>) -> Option<asr::StreamingAsrRunner> + Send>;

impl GateWorker {
    fn start(
        active_shared: Arc<Mutex<SharedAudio>>,
        trial_dir: PathBuf,
        initial: CascadedSettings,
    ) -> Result<Self, String> {
        let (neural_gate, init_degraded) =
            gate::mobile::build_gate(initial.gate.clone(), Some(&trial_dir));
        let streaming_factory: StreamingFactory = Box::new(|dir, sink| {
            asr::StreamingAsrRunner::start(dir, move |p| {
                if let Ok(sh) = sink.lock()
                    && let Ok(mut b) = sh.lock()
                {
                    b.push_cascaded_event(CascadedAudioEvent::streaming_partial(
                        p.text,
                        p.is_endpoint,
                    ));
                }
            })
            .ok()
        });
        Self::with_runner(
            active_shared,
            initial,
            neural_gate,
            init_degraded,
            streaming_factory,
        )
    }

    fn with_runner(
        active_shared: Arc<Mutex<SharedAudio>>,
        initial: CascadedSettings,
        mut neural_gate: gate::NeuralGate,
        init_degraded: Option<(String, String)>,
        mut streaming_factory: StreamingFactory,
    ) -> Result<Self, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let cfg_ver = Arc::new(AtomicU64::new(1));
        let settings = Arc::new(Mutex::new((
            initial.gate.clone(),
            initial.streaming_enabled,
            initial.zipformer_dir.clone(),
            1u64,
        )));
        let (stopping, ver_ref, cfg_ref) = (stop.clone(), cfg_ver.clone(), settings.clone());
        let thread = std::thread::Builder::new()
            .name("looi-gate".into())
            .spawn(move || {
                if let Some((stage, reason)) = init_degraded
                    && let Ok(shared) = active_shared.lock()
                    && let Ok(mut buf) = shared.lock()
                {
                    buf.push_cascaded_event(CascadedAudioEvent::gate_degraded(stage, reason));
                }
                let mut seen_epoch = active_shared
                    .lock()
                    .ok()
                    .and_then(|s| s.lock().ok().map(|b| b.gate_epoch))
                    .unwrap_or(0);
                let mut seen_cfg_ver = 0u64;
                let mut seen_streaming_cfg: (bool, Option<PathBuf>) = (false, None);
                let mut streaming: Option<asr::StreamingAsrRunner> = None;
                let (mut mic_sum_sq, mut mic_count, mut mic_zero_emitted) = (0.0f64, 0usize, false);
                while !stopping.load(Ordering::Acquire) {
                    if let Ok(g) = cfg_ref.lock()
                        && g.3 != seen_cfg_ver
                    {
                        seen_cfg_ver = g.3;
                        neural_gate.update_config(g.0.clone());
                        let next_streaming = (g.1, g.2.clone());
                        if next_streaming != seen_streaming_cfg {
                            seen_streaming_cfg = next_streaming;
                            streaming = if g.1 {
                                g.2.as_deref()
                                    .and_then(|dir| streaming_factory(dir, active_shared.clone()))
                            } else {
                                None
                            };
                        }
                    }
                    let shared = match active_shared.lock() {
                        Ok(s) => s.clone(),
                        Err(_) => break,
                    };
                    let (epoch, chunks, ai_speaking) = {
                        let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                        while state.gate_queue.is_empty()
                            && state.gate_epoch == seen_epoch
                            && ver_ref.load(Ordering::Acquire) == seen_cfg_ver
                            && !stopping.load(Ordering::Acquire)
                        {
                            let sig = state.gate_notify.clone();
                            state = sig.wait(state).unwrap_or_else(|e| e.into_inner());
                        }
                        let ai = state.pending_samples > state.cue_pending_samples
                            || state.system_tts_speaking;
                        (
                            state.gate_epoch,
                            state.gate_queue.drain(..).collect::<Vec<_>>(),
                            ai,
                        )
                    };
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    if epoch != seen_epoch {
                        neural_gate.reset();
                        if let Some(runner) = &streaming {
                            runner.reset();
                        }
                        mic_sum_sq = 0.0;
                        mic_count = 0;
                        if !mic_zero_emitted {
                            if let Ok(mut state) = shared.lock() {
                                state.push_cascaded_event(CascadedAudioEvent::mic_level(0.0));
                            }
                            mic_zero_emitted = true;
                        }
                        seen_epoch = epoch;
                    }
                    for chunk in chunks {
                        mic_zero_emitted = false;
                        for pair in chunk.as_chunks::<2>().0 {
                            let s = i16::from_le_bytes(*pair);
                            let f = f64::from(s) / 32768.0;
                            mic_sum_sq += f * f;
                            mic_count += 1;
                            if mic_count >= 640 {
                                let level = ((mic_sum_sq / mic_count as f64).sqrt() * 3.2).min(1.0);
                                mic_sum_sq = 0.0;
                                mic_count = 0;
                                if let Ok(mut state) = shared.lock() {
                                    state.push_cascaded_event(CascadedAudioEvent::mic_level(level));
                                }
                            }
                        }
                        let outputs = neural_gate.step_chunk_with_streaming(
                            &chunk,
                            ai_speaking,
                            |stream_ev| {
                                if let Some(runner) = &streaming {
                                    match stream_ev {
                                        gate::GateStreamEvent::Reset => runner.reset(),
                                        gate::GateStreamEvent::Pcm16(samples) => {
                                            runner.push_i16(samples);
                                        }
                                    }
                                }
                            },
                        );
                        for ev in outputs {
                            let mapped = match ev {
                                gate::GateOutput::SpeechStart { duration_ms, rms } => {
                                    CascadedAudioEvent::speech_start(duration_ms, rms)
                                }
                                gate::GateOutput::UtteranceWav {
                                    wav,
                                    duration_ms,
                                    rms,
                                } => CascadedAudioEvent::utterance_wav(wav, duration_ms, rms),
                                gate::GateOutput::Degraded { stage, reason } => {
                                    CascadedAudioEvent::gate_degraded(stage, reason)
                                }
                            };
                            if let Ok(mut state) = shared.lock() {
                                state.push_cascaded_event(mapped);
                            }
                        }
                    }
                }
            })
            .map_err(|_| "gate.init:ERR_THREAD_SPAWN:Cannot start neural gate worker")?;
        Ok(Self {
            thread,
            stop,
            cfg_ver,
            settings,
        })
    }

    fn update(&self, next: &CascadedSettings) {
        if let Ok(mut g) = self.settings.lock() {
            g.0 = next.gate.clone();
            g.1 = next.streaming_enabled;
            g.2 = next.zipformer_dir.clone();
            g.3 = g.3.wrapping_add(1);
            self.cfg_ver.store(g.3, Ordering::Release);
        }
    }

    fn stop(&mut self, shared: &SharedAudio) {
        self.stop.store(true, Ordering::Release);
        if let Ok(state) = shared.lock() {
            state.gate_notify.notify_all();
        }
    }
}

struct KwsWorker {
    stop: Arc<AtomicBool>,
}
impl KwsWorker {
    fn start(shared: SharedAudio, directory: PathBuf) -> Result<Self, String> {
        Self::with_spotter(shared, kws::KeywordSpotter::new(&directory)?)
    }
    fn with_spotter(shared: SharedAudio, mut spotter: kws::KeywordSpotter) -> Result<Self, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let _ = std::thread::Builder::new()
            .name("looi-kws".into())
            .spawn(move || {
                let mut seen_epoch = u64::MAX;
                while !stopping.load(Ordering::Acquire) {
                    let (epoch, chunks) = {
                        let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                        while state.kws_queue.is_empty() && !stopping.load(Ordering::Acquire) {
                            let signal = state.kws_notify.clone();
                            state = signal.wait(state).unwrap_or_else(|e| e.into_inner());
                        }
                        (
                            state.kws_epoch,
                            state.kws_queue.drain(..).collect::<Vec<_>>(),
                        )
                    };
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    if epoch != seen_epoch {
                        spotter.reset();
                        seen_epoch = epoch;
                        if let Ok(mut state) = shared.lock() {
                            let start_16k = state.captured_samples;
                            state.kws_stream_start_16k = start_16k;
                            state.wake_ring.set_kws_stream_start(start_16k);
                        }
                    }
                    for chunk in chunks {
                        if let Some(hit) = spotter.accept_pcm16_with_timing(&chunk) {
                            let snapshot_and_geo = {
                                let state = shared.lock().unwrap_or_else(|e| e.into_inner());
                                if state.kws_epoch != seen_epoch
                                    || state.mode != CaptureMode::KwsStandby
                                {
                                    None
                                } else if !state.wake_doa_enabled {
                                    Some((
                                        None,
                                        None,
                                        state.mic_geometry.clone(),
                                        String::new(),
                                        String::new(),
                                    ))
                                } else if !state.doa_available {
                                    Some((
                                        None,
                                        None,
                                        state.mic_geometry.clone(),
                                        state.doa_degrade_code.clone(),
                                        state.doa_degrade_reason.clone(),
                                    ))
                                } else {
                                    let win = state.wake_ring.extract_wake_window(
                                        hit.start_time_sec,
                                        hit.end_time_sec,
                                        state.captured_samples,
                                    );
                                    Some((
                                        Some(win),
                                        Some(platform::orientation_sign()),
                                        state.mic_geometry.clone(),
                                        String::new(),
                                        String::new(),
                                    ))
                                }
                            };
                            let doa_snapshot = match snapshot_and_geo {
                                None => continue,
                                Some((None, _, geo, code, reason)) => {
                                    if code.is_empty() && reason.is_empty() {
                                        None
                                    } else {
                                        Some(WakeDoaSnapshot {
                                            status: "degraded".into(),
                                            mic_geometry_source: geo.source,
                                            degrade_code: code,
                                            degrade_reason: reason,
                                            ..Default::default()
                                        })
                                    }
                                }
                                Some((Some(win), orient_sign, mut geo, _, _)) => {
                                    if let Some(sign) = orient_sign {
                                        geo.orientation_sign = sign;
                                    }
                                    let t0 = std::time::Instant::now();
                                    let localizer = doa::GccPhat2MicLocalizer;
                                    let est =
                                        doa::SoundSourceLocalizer::estimate(&localizer, &win, &geo);
                                    let compute_ms = t0.elapsed().as_secs_f64() * 1000.0;
                                    Some(WakeDoaSnapshot {
                                        status: est.status,
                                        azimuth_deg: est.azimuth_deg,
                                        confidence: est.confidence,
                                        snr_db: est.snr_db,
                                        psr: est.psr,
                                        inlier_ratio: est.inlier_ratio,
                                        compute_ms,
                                        mic_geometry_source: est.mic_geometry_source,
                                        degrade_code: est.degrade_code,
                                        degrade_reason: est.degrade_reason,
                                    })
                                }
                            };
                            let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                            if state.kws_epoch == seen_epoch
                                && state.mode == CaptureMode::KwsStandby
                            {
                                state.detected_wake_word = Some(hit.word);
                                state.detected_wake_doa = doa_snapshot;
                                let start_16k = state.captured_samples;
                                state.kws_stream_start_16k = start_16k;
                                state.wake_ring.set_kws_stream_start(start_16k);
                            }
                            break;
                        }
                    }
                }
            })
            .map_err(|_| "Cannot start local wake worker")?;
        Ok(Self { stop })
    }
    fn stop(&mut self, shared: &SharedAudio) {
        self.stop.store(true, Ordering::Release);
        if let Ok(state) = shared.lock() {
            state.kws_notify.notify_all();
        }
        // The worker owns its old session buffers and frees its model there.
        // A route change never waits for inference or model destruction.
    }
}
