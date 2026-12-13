type GateSettingsState = (gate::GateConfig, bool, Option<PathBuf>, u64);

struct GateWorker {
    thread: std::thread::JoinHandle<()>,
    stop: Arc<AtomicBool>,
    cfg_ver: Arc<AtomicU64>,
    settings: Arc<Mutex<GateSettingsState>>,
    active_shared: Arc<Mutex<SharedAudio>>,
}

type StreamingFactory =
    Arc<dyn Fn(&Path, Arc<Mutex<SharedAudio>>) -> Option<asr::StreamingAsrRunner> + Send + Sync>;

type GateBuilder =
    Box<dyn FnOnce(gate::GateConfig) -> (gate::NeuralGate, Option<(String, String)>) + Send>;

impl GateWorker {
    fn start(
        active_shared: Arc<Mutex<SharedAudio>>,
        trial_dir: PathBuf,
        initial: CascadedSettings,
        sense_voice: Arc<asr::SenseVoiceRunner>,
    ) -> Result<Self, String> {
        let streaming_factory: StreamingFactory = Arc::new(|dir, sink| {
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
        Self::start_with_builder(
            active_shared,
            initial,
            Box::new(move |cfg| gate::mobile::build_gate(cfg, Some(&trial_dir))),
            streaming_factory,
            sense_voice,
        )
    }

    #[cfg(all(test, not(any(target_os = "ios", target_os = "android"))))]
    fn with_runner(
        active_shared: Arc<Mutex<SharedAudio>>,
        initial: CascadedSettings,
        neural_gate: gate::NeuralGate,
        init_degraded: Option<(String, String)>,
        streaming_factory: StreamingFactory,
        sense_voice: Arc<asr::SenseVoiceRunner>,
    ) -> Result<Self, String> {
        Self::start_with_builder(
            active_shared,
            initial,
            Box::new(move |_| (neural_gate, init_degraded)),
            streaming_factory,
            sense_voice,
        )
    }

    fn start_with_builder(
        active_shared: Arc<Mutex<SharedAudio>>,
        initial: CascadedSettings,
        gate_builder: GateBuilder,
        streaming_factory: StreamingFactory,
        sense_voice: Arc<asr::SenseVoiceRunner>,
    ) -> Result<Self, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let cfg_ver = Arc::new(AtomicU64::new(1));
        let settings = Arc::new(Mutex::new((
            initial.gate.clone(),
            initial.streaming_enabled,
            initial.zipformer_dir.clone(),
            1u64,
        )));
        let (stopping, ver_ref, cfg_ref, worker_active_shared) = (
            stop.clone(),
            cfg_ver.clone(),
            settings.clone(),
            active_shared.clone(),
        );
        let init_gate_cfg = initial.gate.clone();
        let thread = std::thread::Builder::new()
            .name("looi-gate".into())
            .spawn(move || {
                // Build neural VAD + Smart-Turn on the background gate thread so
                // `setCaptureMode("cascaded")` never blocks Runtime VM #2.
                if stopping.load(Ordering::Acquire) {
                    return;
                }
                let (mut neural_gate, init_degraded) = gate_builder(init_gate_cfg);
                if stopping.load(Ordering::Acquire) {
                    return;
                }
                if let Some((stage, reason)) = init_degraded
                    && let Ok(shared) = worker_active_shared.lock()
                    && let Ok(mut buf) = shared.lock()
                {
                    buf.push_cascaded_event(CascadedAudioEvent::gate_degraded(stage, reason));
                }
                let mut seen_epoch = worker_active_shared
                    .lock()
                    .ok()
                    .and_then(|s| s.lock().ok().map(|b| b.gate_epoch))
                    .unwrap_or(0);
                let mut seen_cfg_ver = 0u64;
                let mut seen_streaming_cfg: (bool, Option<PathBuf>) = (false, None);
                let mut streaming: Option<asr::StreamingAsrRunner> = None;
                let streaming_gen = Arc::new(AtomicU64::new(0));
                let streaming_ready: Arc<Mutex<Option<(u64, asr::StreamingAsrRunner)>>> =
                    Arc::new(Mutex::new(None));
                let streaming_ready_flag = Arc::new(AtomicBool::new(false));
                let mut zipformer_inits: Vec<std::thread::JoinHandle<()>> = Vec::new();
                let (mut mic_sum_sq, mut mic_count, mut mic_zero_emitted) = (0.0f64, 0usize, false);
                let mut local_chunks: Vec<Vec<u8>> = Vec::with_capacity(MAX_GATE_CHUNKS);
                let mut batch_events: Vec<CascadedAudioEvent> = Vec::with_capacity(16);
                while !stopping.load(Ordering::Acquire) {
                    if streaming_ready_flag.load(Ordering::Acquire)
                        && let Ok(mut slot) = streaming_ready.lock()
                    {
                        streaming_ready_flag.store(false, Ordering::Release);
                        if let Some((ready_gen, runner)) = slot.take()
                            && ready_gen == streaming_gen.load(Ordering::Acquire)
                        {
                            streaming = Some(runner);
                        }
                    }
                    if let Ok(g) = cfg_ref.lock()
                        && g.3 != seen_cfg_ver
                    {
                        seen_cfg_ver = g.3;
                        neural_gate.update_config(g.0.clone());
                        let next_streaming = (g.1, g.2.clone());
                        if next_streaming != seen_streaming_cfg {
                            seen_streaming_cfg = next_streaming;
                            let load_gen = streaming_gen.fetch_add(1, Ordering::AcqRel) + 1;
                            streaming = None;
                            if let Ok(mut slot) = streaming_ready.lock() {
                                *slot = None;
                                streaming_ready_flag.store(false, Ordering::Release);
                            }
                            zipformer_inits.retain(|h| !h.is_finished());
                            if g.1
                                && let Some(dir) = g.2.clone()
                            {
                                let factory = streaming_factory.clone();
                                let sink = worker_active_shared.clone();
                                let ready = streaming_ready.clone();
                                let ready_flag = streaming_ready_flag.clone();
                                let gen_ref = streaming_gen.clone();
                                let stop_ref = stopping.clone();
                                if let Ok(handle) = std::thread::Builder::new()
                                    .name("looi-zipformer-init".into())
                                    .spawn(move || {
                                        if stop_ref.load(Ordering::Acquire)
                                            || gen_ref.load(Ordering::Acquire) != load_gen
                                        {
                                            return;
                                        }
                                        if let Some(runner) = factory(&dir, sink.clone()) {
                                            let stored = if let Ok(mut slot) = ready.lock() {
                                                if !stop_ref.load(Ordering::Acquire)
                                                    && gen_ref.load(Ordering::Acquire) == load_gen
                                                {
                                                    *slot = Some((load_gen, runner));
                                                    ready_flag.store(true, Ordering::Release);
                                                    true
                                                } else {
                                                    false
                                                }
                                            } else {
                                                false
                                            };
                                            if stored
                                                && let Ok(sh) = sink.lock()
                                                && let Ok(st) = sh.lock()
                                            {
                                                st.gate_notify.notify_one();
                                            }
                                        }
                                    })
                                {
                                    zipformer_inits.push(handle);
                                }
                            }
                        }
                    }
                    let shared = match worker_active_shared.lock() {
                        Ok(s) => s.clone(),
                        Err(_) => break,
                    };
                    local_chunks.clear();
                    let (retired, epoch, ai_speaking) = {
                        let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                        while state.gate_queue.is_empty()
                            && state.gate_epoch == seen_epoch
                            && ver_ref.load(Ordering::Acquire) == seen_cfg_ver
                            && !streaming_ready_flag.load(Ordering::Acquire)
                            && !state.retired
                            && !stopping.load(Ordering::Acquire)
                        {
                            let sig = state.gate_notify.clone();
                            state = sig.wait(state).unwrap_or_else(|e| e.into_inner());
                        }
                        if state.retired {
                            (true, state.gate_epoch, false)
                        } else {
                            if state.cue_pending_samples == 0 {
                                state.cue_has_speech = false;
                            }
                            let ai = state.pending_samples > state.cue_pending_samples
                                || (state.cue_has_speech && state.cue_pending_samples > 0)
                                || state.system_tts_speaking;
                            local_chunks.extend(state.gate_queue.drain(..));
                            (false, state.gate_epoch, ai)
                        }
                    };
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    if retired {
                        continue;
                    }
                    if streaming_ready_flag.load(Ordering::Acquire)
                        && let Ok(mut slot) = streaming_ready.lock()
                    {
                        streaming_ready_flag.store(false, Ordering::Release);
                        if let Some((ready_gen, runner)) = slot.take()
                            && ready_gen == streaming_gen.load(Ordering::Acquire)
                        {
                            streaming = Some(runner);
                        }
                    }
                    batch_events.clear();
                    if epoch != seen_epoch {
                        neural_gate.reset();
                        if let Some(runner) = &streaming {
                            runner.reset();
                        }
                        mic_sum_sq = 0.0;
                        mic_count = 0;
                        if !mic_zero_emitted {
                            batch_events.push(CascadedAudioEvent::mic_level(0.0));
                            mic_zero_emitted = true;
                        }
                        seen_epoch = epoch;
                    }
                    const INV_I16_F64: f64 = 1.0 / 32768.0;
                    for chunk in &local_chunks {
                        mic_zero_emitted = false;
                        for pair in chunk.as_chunks::<2>().0 {
                            let f = f64::from(i16::from_le_bytes(*pair)) * INV_I16_F64;
                            mic_sum_sq += f * f;
                            mic_count += 1;
                            if mic_count >= 320 {
                                let level = ((mic_sum_sq / mic_count as f64).sqrt() * 3.2).min(1.0);
                                mic_sum_sq = 0.0;
                                mic_count = 0;
                                batch_events.push(CascadedAudioEvent::mic_level(level));
                            }
                        }
                        let outputs = neural_gate.step_chunk_with_streaming(
                            chunk,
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
                                gate::GateOutput::UtteranceF32 {
                                    samples,
                                    duration_ms,
                                    rms,
                                } => {
                                    let utt_id = sense_voice
                                        .submit_utterance_f32(gate::GATE_SAMPLE_RATE, samples);
                                    CascadedAudioEvent::utterance_local(utt_id, duration_ms, rms)
                                }
                                gate::GateOutput::Degraded { stage, reason } => {
                                    CascadedAudioEvent::gate_degraded(stage, reason)
                                }
                            };
                            batch_events.push(mapped);
                        }
                    }
                    if (!batch_events.is_empty() || !local_chunks.is_empty())
                        && let Ok(mut state) = shared.lock()
                    {
                        for ev in batch_events.drain(..) {
                            state.push_cascaded_event(ev);
                        }
                        state.recycle_gate_chunks(local_chunks.drain(..));
                    }
                }
                streaming_gen.fetch_add(1, Ordering::AcqRel);
                streaming_ready_flag.store(false, Ordering::Release);
                if let Ok(mut slot) = streaming_ready.lock() {
                    *slot = None;
                }
                drop(streaming);
                for handle in zipformer_inits {
                    let _ = handle.join();
                }
            })
            .map_err(|_| "gate.init:ERR_THREAD_SPAWN:Cannot start neural gate worker")?;
        Ok(Self {
            thread,
            stop,
            cfg_ver,
            settings,
            active_shared,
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
        if let Ok(active) = self.active_shared.lock()
            && !Arc::ptr_eq(&active, shared)
            && let Ok(state) = active.lock()
        {
            state.gate_notify.notify_all();
        }
    }
}

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub(super) trait KwsBackend: Send {
    fn reset(&mut self);
    fn accept_pcm16_with_timing(&mut self, bytes: &[u8]) -> Option<kws::KwsDetection>;
}

impl KwsBackend for kws::KeywordSpotter {
    fn reset(&mut self) {
        kws::KeywordSpotter::reset(self);
    }
    fn accept_pcm16_with_timing(&mut self, bytes: &[u8]) -> Option<kws::KwsDetection> {
        kws::KeywordSpotter::accept_pcm16_with_timing(self, bytes)
    }
}

pub(super) type DoaEstimateFn = Arc<
    dyn Fn(&wake_ring::WakeWindowSnapshot, &doa::MicArrayGeometry) -> doa::DoaEstimate
        + Send
        + Sync,
>;

pub(super) type DoaSpawnFn =
    Arc<dyn Fn(Box<dyn FnOnce() + Send>) -> std::io::Result<()> + Send + Sync>;

fn default_doa_estimator() -> DoaEstimateFn {
    Arc::new(|win, geo| doa::SoundSourceLocalizer::estimate(&doa::GccPhat2MicLocalizer, win, geo))
}

fn default_doa_spawner() -> DoaSpawnFn {
    Arc::new(|task| {
        std::thread::Builder::new()
            .name("looi-doa".into())
            .spawn(task)
            .map(|_| ())
    })
}

struct KwsWorker {
    stop: Arc<AtomicBool>,
}
impl KwsWorker {
    fn start(active_shared: Arc<Mutex<SharedAudio>>, directory: PathBuf) -> Result<Self, String> {
        Self::with_spotter(active_shared, kws::KeywordSpotter::new(&directory)?)
    }
    fn with_spotter(
        active_shared: Arc<Mutex<SharedAudio>>,
        spotter: kws::KeywordSpotter,
    ) -> Result<Self, String> {
        Self::with_backend(active_shared, Box::new(spotter), default_doa_estimator())
    }
    #[cfg_attr(
        not(any(target_os = "ios", target_os = "android", test)),
        allow(dead_code)
    )]
    fn with_backend(
        active_shared: Arc<Mutex<SharedAudio>>,
        spotter: Box<dyn KwsBackend>,
        doa_estimator: DoaEstimateFn,
    ) -> Result<Self, String> {
        Self::with_backend_and_spawner(active_shared, spotter, doa_estimator, default_doa_spawner())
    }
    #[cfg_attr(
        not(any(target_os = "ios", target_os = "android", test)),
        allow(dead_code)
    )]
    fn with_backend_and_spawner(
        active_shared: Arc<Mutex<SharedAudio>>,
        mut spotter: Box<dyn KwsBackend>,
        doa_estimator: DoaEstimateFn,
        doa_spawner: DoaSpawnFn,
    ) -> Result<Self, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let _ = std::thread::Builder::new()
            .name("looi-kws".into())
            .spawn(move || {
                let mut seen_shared_ptr: usize = 0;
                let mut seen_epoch = u64::MAX;
                let mut stream_aligned = false;
                let mut local_chunks: Vec<(Vec<u8>, u64)> = Vec::with_capacity(MAX_KWS_CHUNKS);
                while !stopping.load(Ordering::Acquire) {
                    let shared = match active_shared.lock() {
                        Ok(s) => s.clone(),
                        Err(_) => break,
                    };
                    let shared_ptr = Arc::as_ptr(&shared) as usize;
                    local_chunks.clear();
                    let (retired, epoch) = {
                        let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                        while state.kws_queue.is_empty()
                            && !state.retired
                            && !stopping.load(Ordering::Acquire)
                        {
                            let signal = state.kws_notify.clone();
                            state = signal.wait(state).unwrap_or_else(|e| e.into_inner());
                        }
                        local_chunks.extend(state.kws_queue.drain(..));
                        (state.retired, state.kws_epoch)
                    };
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    if retired {
                        continue;
                    }
                    if shared_ptr != seen_shared_ptr || epoch != seen_epoch {
                        spotter.reset();
                        seen_shared_ptr = shared_ptr;
                        seen_epoch = epoch;
                        stream_aligned = false;
                    }
                    if !stream_aligned {
                        if let Some((_, first_chunk_start_16k)) = local_chunks.first() {
                            let start_16k = *first_chunk_start_16k;
                            if let Ok(mut state) = shared.lock() {
                                state.kws_stream_start_16k = start_16k;
                                state.wake_ring.set_kws_stream_start(start_16k);
                            }
                            stream_aligned = true;
                        }
                    }
                    for (chunk, _chunk_start_16k) in &local_chunks {
                        if let Some(hit) = spotter.accept_pcm16_with_timing(chunk) {
                            stream_aligned = false;
                            let hit_ctx = {
                                let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                                if state.kws_epoch != seen_epoch
                                    || state.mode != CaptureMode::KwsStandby
                                {
                                    None
                                } else {
                                    let next_seq = if state.wake_seq == u32::MAX {
                                        1
                                    } else {
                                        state.wake_seq + 1
                                    };
                                    state.wake_seq = next_seq;
                                    state.clear_kws_queue();
                                    state.kws_epoch = state.kws_epoch.wrapping_add(1);
                                    seen_epoch = state.kws_epoch;
                                    let captured_16k = state.captured_samples;
                                    state.kws_stream_start_16k = captured_16k;

                                    // Freeze the immutable wake window BEFORE publishing `detected_wake_word`
                                    // and BEFORE advancing wake_ring's model origin to `captured_16k`.
                                    let frozen_win = if !state.wake_doa_enabled {
                                        state.wake_ring.set_kws_stream_start(captured_16k);
                                        state.detected_wake_doa = None;
                                        state.detected_wake_doa_seq = None;
                                        None
                                    } else if !state.doa_available {
                                        state.wake_ring.set_kws_stream_start(captured_16k);
                                        state.detected_wake_doa = Some(WakeDoaSnapshot {
                                            status: "degraded".into(),
                                            mic_geometry_source: state.mic_geometry.source.clone(),
                                            degrade_code: state.doa_degrade_code.clone(),
                                            degrade_reason: state.doa_degrade_reason.clone(),
                                            ..Default::default()
                                        });
                                        state.detected_wake_doa_seq = Some(next_seq);
                                        None
                                    } else {
                                        let win =
                                            state.wake_ring.extract_wake_window_and_set_origin(
                                                hit.start_time_sec,
                                                hit.end_time_sec,
                                                captured_16k,
                                                captured_16k,
                                            );
                                        state.detected_wake_doa = None;
                                        state.detected_wake_doa_seq = None;
                                        Some(win)
                                    };

                                    // Publish wake_word only after window snapshot ownership is detached from ring.
                                    state.detected_wake_word = Some(hit.word);
                                    state.detected_wake_seq = Some(next_seq);
                                    frozen_win
                                        .map(|win| (next_seq, win, state.mic_geometry.clone()))
                                }
                            };
                            if let Some((wake_seq, win, mut geo)) = hit_ctx {
                                // Lock-free atomic orientation read outside SharedAudio lock.
                                geo.orientation_sign = platform::orientation_sign();
                                let doa_shared = shared.clone();
                                let estimator = doa_estimator.clone();
                                let geo_source = geo.source.clone();
                                if let Err(err) = doa_spawner(Box::new(move || {
                                    let t0 = std::time::Instant::now();
                                    let est = estimator(&win, &geo);
                                    let compute_ms = t0.elapsed().as_secs_f64() * 1000.0;
                                    let snap = WakeDoaSnapshot {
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
                                    };
                                    if let Ok(mut state) = doa_shared.lock()
                                        && state.wake_seq == wake_seq
                                    {
                                        state.detected_wake_doa = Some(snap);
                                        state.detected_wake_doa_seq = Some(wake_seq);
                                    }
                                })) {
                                    if let Ok(mut state) = shared.lock()
                                        && state.wake_seq == wake_seq
                                    {
                                        state.detected_wake_doa = Some(WakeDoaSnapshot {
                                            status: "degraded".into(),
                                            mic_geometry_source: geo_source,
                                            degrade_code: "ERR_DOA_WORKER_SPAWN".into(),
                                            degrade_reason: format!(
                                                "Failed to spawn DoA worker thread: {err}"
                                            ),
                                            ..Default::default()
                                        });
                                        state.detected_wake_doa_seq = Some(wake_seq);
                                    }
                                }
                            }
                            break;
                        }
                    }
                    if !local_chunks.is_empty()
                        && let Ok(mut state) = shared.lock()
                    {
                        state.recycle_kws_chunks(local_chunks.drain(..).map(|(buf, _)| buf));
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
