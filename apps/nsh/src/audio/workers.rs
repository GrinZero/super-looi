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
                            if !ev.utterance_id.is_empty() {
                                state.active_cascaded_utterance_id = ev.utterance_id.clone();
                            }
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
                                    let prev_stream_start = state.kws_stream_start_16k;
                                    let kws_end_16k = hit
                                        .end_time_sec
                                        .filter(|e| e.is_finite() && *e >= 0.0)
                                        .map(|e| {
                                            prev_stream_start
                                                .saturating_add(
                                                    (f64::from(e) * 16_000.0).round() as u64
                                                )
                                                .min(captured_16k)
                                        })
                                        .unwrap_or(captured_16k);
                                    state.kws_stream_start_16k = captured_16k;
                                    state.fastpath_wake_signal = Some((next_seq, kws_end_16k));
                                    state.fastpath_standby_eval_active = true;
                                    state.fastpath_notify.notify_one();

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

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
struct FastPathWorker {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

const FP_VAD_FRAME_SAMPLES: usize = gate::VAD_FRAME_SAMPLES; // 512 samples = 32ms @ 16 kHz
const FP_PREROLL_FRAMES: usize = 3; // 96ms pre-roll (< 160ms chunk-16 so bilingual Zipformer starts on speech, never pure-zero English prior)
const FP_POST_WAKE_NO_SPEECH_MAX_SAMPLES: usize = 10_240; // 640ms fast bailout when user only said wake word
const FP_SILENCE_END_SAMPLES: usize = 4_096; // 256ms silence after speech -> finalize & flush
const FP_MAX_POST_WAKE_SPEECH_SAMPLES: usize = 44_800; // 2.8s max post-wake speech (Fail-Closed Miss if exceeded)
const FP_MAX_OPEN_SPEECH_SAMPLES: usize = 57_600; // 3.6s max open-session speech (Fail-Closed Miss if exceeded)

impl FastPathWorker {
    fn start(
        active_shared: Arc<Mutex<SharedAudio>>,
        engine: Arc<fastpath::FastPathEngine>,
        kws_dir: PathBuf,
    ) -> Result<Self, String> {
        let trial_dir = kws_dir.clone();
        Self::start_inner(
            active_shared,
            engine,
            Some(trial_dir),
            Box::new(move || fastpath::frontend::create_default_phoneme_frontend(&kws_dir).ok()),
        )
    }

    #[cfg(test)]
    fn start_with_frontend(
        active_shared: Arc<Mutex<SharedAudio>>,
        engine: Arc<fastpath::FastPathEngine>,
        frontend: Option<Box<dyn fastpath::frontend::PhonemeFrontend>>,
    ) -> Result<Self, String> {
        Self::start_inner(active_shared, engine, None, Box::new(move || frontend))
    }

    fn start_inner(
        active_shared: Arc<Mutex<SharedAudio>>,
        engine: Arc<fastpath::FastPathEngine>,
        vad_trial_dir: Option<PathBuf>,
        frontend_builder: Box<
            dyn FnOnce() -> Option<Box<dyn fastpath::frontend::PhonemeFrontend>> + Send,
        >,
    ) -> Result<Self, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let thread = std::thread::Builder::new()
            .name("looi-fastpath".into())
            .spawn(move || {
                // Lazily initialize bundled Silero VAD v6.2 (protected by NativeTrial crash fuse)
                // + bundled 3M Zipformer phoneme frontend off the main/runtime threads.
                let mut silero_vad: Option<Box<dyn gate::VadBackend>> =
                    gate::mobile::create_silero_vad(vad_trial_dir.as_deref()).ok();
                let mut energy_vad = gate::EnergyGate::default();
                let mut frontend: Option<Box<dyn fastpath::frontend::PhonemeFrontend>> =
                    frontend_builder();

                let mut seen_shared_ptr: usize = 0;
                let mut seen_epoch = u64::MAX;
                let mut local_chunks: Vec<(Vec<u8>, u64)> = Vec::with_capacity(MAX_FASTPATH_CHUNKS);
                let mut slfp_state = fastpath::model::SlfpStreamingState::new();
                let mut token_steps: Vec<fastpath::model::TokenStepOutput> = Vec::with_capacity(64);
                let mut token_ids: Vec<u16> = Vec::with_capacity(64);

                let mut pending_i16: Vec<i16> = Vec::with_capacity(FP_VAD_FRAME_SAMPLES * 4);
                let mut pending_start_16k: u64 = 0;
                let mut preroll_frames: VecDeque<[i16; FP_VAD_FRAME_SAMPLES]> =
                    VecDeque::with_capacity(FP_PREROLL_FRAMES + 1);
                let mut in_speech = false;
                let mut drain_until_silence = false;
                let mut speech_samples = 0usize;
                let mut silence_samples = 0usize;
                let mut post_wake_wait_samples = 0usize;
                let mut segment_start_16k = 0u64;
                // (wake_seq, kws_end_16k, rewind_from_16k, ingested_until_16k)
                let mut post_wake_eval: Option<(u32, u64, u64, u64)> = None;
                let mut utt_seq: u64 = 0;

                let reset_segment =
                    |silero: &mut Option<Box<dyn gate::VadBackend>>,
                     energy: &mut gate::EnergyGate,
                     fe: &mut Option<Box<dyn fastpath::frontend::PhonemeFrontend>>,
                     st: &mut fastpath::model::SlfpStreamingState,
                     steps: &mut Vec<fastpath::model::TokenStepOutput>,
                     toks: &mut Vec<u16>,
                     pending: &mut Vec<i16>,
                     preroll: &mut VecDeque<[i16; FP_VAD_FRAME_SAMPLES]>,
                     in_speech: &mut bool,
                     speech_samples: &mut usize,
                     silence_samples: &mut usize,
                     post_wake_wait: &mut usize| {
                        if let Some(v) = silero.as_mut() {
                            v.reset();
                        }
                        energy.reset();
                        if let Some(f) = fe.as_mut() {
                            f.reset();
                        }
                        st.reset();
                        steps.clear();
                        toks.clear();
                        pending.clear();
                        preroll.clear();
                        *in_speech = false;
                        *speech_samples = 0;
                        *silence_samples = 0;
                        *post_wake_wait = 0;
                    };

                let eval_vad_frame = |silero: &mut Option<Box<dyn gate::VadBackend>>,
                                      energy: &mut gate::EnergyGate,
                                      frame_i16: &[i16; FP_VAD_FRAME_SAMPLES],
                                      currently_in_speech: bool|
                 -> bool {
                    let mut frame_f32 = [0.0f32; FP_VAD_FRAME_SAMPLES];
                    for (dst, &s) in frame_f32.iter_mut().zip(frame_i16.iter()) {
                        *dst = f32::from(s) / 32768.0;
                    }
                    if let Some(v) = silero.as_mut() {
                        match v.speech_prob(&frame_f32) {
                            Ok(prob) => {
                                let thresh = if currently_in_speech { 0.35 } else { 0.50 };
                                return prob >= thresh;
                            }
                            Err(_) => {
                                *silero = None;
                            }
                        }
                    }
                    energy.is_speech(&frame_f32, false).0
                };

                while !stopping.load(Ordering::Acquire) {
                    let shared = match active_shared.lock() {
                        Ok(s) => s.clone(),
                        Err(_) => break,
                    };
                    let shared_ptr = Arc::as_ptr(&shared) as usize;
                    local_chunks.clear();
                    let (
                        retired,
                        epoch,
                        mode,
                        wake_signal,
                        wake_ring,
                        generation,
                        casc_utt_id,
                        hold_timed_out,
                    ) = {
                        let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                        while state.fastpath_queue.is_empty()
                            && state.fastpath_wake_signal.is_none()
                            && !state.retired
                            && !stopping.load(Ordering::Acquire)
                        {
                            let sig = state.fastpath_notify.clone();
                            state = sig.wait(state).unwrap_or_else(|e| e.into_inner());
                        }
                        local_chunks.extend(state.fastpath_queue.drain(..));
                        (
                            state.retired,
                            state.fastpath_epoch,
                            state.mode,
                            state.fastpath_wake_signal.take(),
                            state.wake_ring.clone(),
                            state.generation,
                            state.active_cascaded_utterance_id.clone(),
                            state.fastpath_hold_timed_out,
                        )
                    };
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    if retired {
                        continue;
                    }

                    if shared_ptr != seen_shared_ptr || epoch != seen_epoch {
                        seen_shared_ptr = shared_ptr;
                        seen_epoch = epoch;
                        post_wake_eval = None;
                        drain_until_silence = false;
                        reset_segment(
                            &mut silero_vad,
                            &mut energy_vad,
                            &mut frontend,
                            &mut slfp_state,
                            &mut token_steps,
                            &mut token_ids,
                            &mut pending_i16,
                            &mut preroll_frames,
                            &mut in_speech,
                            &mut speech_samples,
                            &mut silence_samples,
                            &mut post_wake_wait_samples,
                        );
                    }

                    let model_opt = engine.model_snapshot();
                    let index_snap = engine.index_snapshot();
                    let mut emitted_event: Option<(FastPathAudioEvent, Option<bool>)> = None;

                    // Handle fresh wake detection handoff signal
                    let mut clear_standby_eval = false;
                    if let Some((wake_seq, kws_end_16k)) = wake_signal {
                        let rewind_from_16k =
                            kws_end_16k.saturating_sub(WAKE_REWIND_PRE_ROLL_SAMPLES);
                        drain_until_silence = false;
                        reset_segment(
                            &mut silero_vad,
                            &mut energy_vad,
                            &mut frontend,
                            &mut slfp_state,
                            &mut token_steps,
                            &mut token_ids,
                            &mut pending_i16,
                            &mut preroll_frames,
                            &mut in_speech,
                            &mut speech_samples,
                            &mut silence_samples,
                            &mut post_wake_wait_samples,
                        );
                        if model_opt.is_none() || frontend.is_none() {
                            utt_seq += 1;
                            let reason = if model_opt.is_none() {
                                engine
                                    .last_model_error()
                                    .unwrap_or_else(|| "fastpath_model_not_loaded".into())
                            } else {
                                "fastpath_phoneme_frontend_unavailable".into()
                            };
                            emitted_event = Some((
                                FastPathAudioEvent {
                                    kind: "fastpath_miss".into(),
                                    utterance_id: format!("wake-{wake_seq}-{utt_seq}"),
                                    top_k_json: "[]".into(),
                                    rewind_from_sample_16k: rewind_from_16k,
                                    generation,
                                    reason,
                                    ..Default::default()
                                },
                                Some(false),
                            ));
                            post_wake_eval = None;
                            clear_standby_eval = true;
                        } else {
                            let cur_total = wake_ring.mono_total_samples_16k();
                            let (actual_start, pre_samples) =
                                wake_ring.read_mono_16k_range(kws_end_16k, cur_total);
                            segment_start_16k = actual_start;
                            pending_start_16k = actual_start;
                            let ingested_until = actual_start + pre_samples.len() as u64;
                            post_wake_eval =
                                Some((wake_seq, kws_end_16k, rewind_from_16k, ingested_until));
                            pending_i16.extend_from_slice(&pre_samples);
                        }
                    }

                    // Process incoming 16k PCM16 chunks in exact 32ms (512-sample) Silero VAD frames
                    let should_eval = emitted_event.is_none()
                        && (mode != CaptureMode::KwsStandby || post_wake_eval.is_some())
                        && model_opt.is_some()
                        && frontend.is_some();

                    let mut settled_open_turn = false;
                    if should_eval {
                        for (chunk_bytes, chunk_start_16k) in &local_chunks {
                            let chunk_samples = (chunk_bytes.len() / 2) as u64;
                            let chunk_end_16k = chunk_start_16k + chunk_samples;
                            let mut skip_samples = 0usize;
                            if let Some((_, _, _, ref mut ingested_until)) = post_wake_eval {
                                if chunk_end_16k <= *ingested_until {
                                    continue;
                                }
                                if *chunk_start_16k < *ingested_until {
                                    skip_samples = (*ingested_until - *chunk_start_16k) as usize;
                                }
                                *ingested_until = chunk_end_16k;
                            }
                            let eff_start_16k = *chunk_start_16k + skip_samples as u64;
                            if pending_i16.is_empty() {
                                pending_start_16k = eff_start_16k;
                            }
                            let byte_off = skip_samples * 2;
                            if byte_off < chunk_bytes.len() {
                                for pair in chunk_bytes[byte_off..].chunks_exact(2) {
                                    pending_i16.push(i16::from_le_bytes([pair[0], pair[1]]));
                                }
                            }
                        }

                        let mut offset = 0usize;
                        while offset + FP_VAD_FRAME_SAMPLES <= pending_i16.len() {
                            let mut frame = [0i16; FP_VAD_FRAME_SAMPLES];
                            frame.copy_from_slice(
                                &pending_i16[offset..offset + FP_VAD_FRAME_SAMPLES],
                            );
                            let frame_pos_16k = pending_start_16k + offset as u64;
                            offset += FP_VAD_FRAME_SAMPLES;

                            let active = eval_vad_frame(
                                &mut silero_vad,
                                &mut energy_vad,
                                &frame,
                                in_speech || drain_until_silence,
                            );

                            // After mid-speech early_exit or window overflow, suppress the remainder
                            // of the same long/chitchat utterance until continuous silence resets it,
                            // preventing the unguarded tail from matching as a brand-new command.
                            if drain_until_silence {
                                if active {
                                    silence_samples = 0;
                                } else {
                                    silence_samples += FP_VAD_FRAME_SAMPLES;
                                    if silence_samples >= FP_SILENCE_END_SAMPLES {
                                        drain_until_silence = false;
                                        silence_samples = 0;
                                        preroll_frames.clear();
                                    }
                                }
                                continue;
                            }

                            let mut early_exit_reason: Option<&'static str> = None;
                            let mut finalize_now = false;
                            let mut fail_closed_miss_reason: Option<&'static str> = None;

                            if !in_speech {
                                if active {
                                    in_speech = true;
                                    silence_samples = 0;
                                    speech_samples = 0;
                                    if post_wake_eval.is_none() {
                                        let pre_len =
                                            (preroll_frames.len() * FP_VAD_FRAME_SAMPLES) as u64;
                                        segment_start_16k = frame_pos_16k.saturating_sub(pre_len);
                                    }
                                    // Flush pre-roll frames into Zipformer so initial consonant is never clipped
                                    if let (Some(fe), Some(m)) =
                                        (frontend.as_mut(), model_opt.as_ref())
                                    {
                                        while let Some(pre_f) = preroll_frames.pop_front() {
                                            for tok in fe.accept_pcm16(&pre_f) {
                                                token_ids.push(tok);
                                                token_steps
                                                    .push(m.step_token(&mut slfp_state, tok));
                                            }
                                        }
                                        for tok in fe.accept_pcm16(&frame) {
                                            token_ids.push(tok);
                                            token_steps.push(m.step_token(&mut slfp_state, tok));
                                        }
                                    }
                                    speech_samples += FP_VAD_FRAME_SAMPLES;
                                } else {
                                    if preroll_frames.len() >= FP_PREROLL_FRAMES {
                                        preroll_frames.pop_front();
                                    }
                                    preroll_frames.push_back(frame);
                                    if post_wake_eval.is_some() {
                                        post_wake_wait_samples += FP_VAD_FRAME_SAMPLES;
                                        if post_wake_wait_samples
                                            >= FP_POST_WAKE_NO_SPEECH_MAX_SAMPLES
                                        {
                                            fail_closed_miss_reason = Some("no_post_wake_speech");
                                        }
                                    }
                                }
                            } else {
                                speech_samples += FP_VAD_FRAME_SAMPLES;
                                if active {
                                    silence_samples = 0;
                                } else {
                                    silence_samples += FP_VAD_FRAME_SAMPLES;
                                }

                                if let (Some(fe), Some(m)) = (frontend.as_mut(), model_opt.as_ref())
                                {
                                    for tok in fe.accept_pcm16(&frame) {
                                        token_ids.push(tok);
                                        token_steps.push(m.step_token(&mut slfp_state, tok));
                                    }
                                }

                                if slfp_state.early_exit_triggered() {
                                    early_exit_reason = Some("streaming_early_exit");
                                } else if token_ids.len() > 48 {
                                    early_exit_reason = Some("streaming_early_exit_length");
                                } else if let Some(rej) =
                                    fastpath::guards::check_phoneme_guardrails(&token_ids)
                                    && matches!(
                                        rej.category,
                                        fastpath::guards::GuardCategory::ChitchatCrossApp
                                            | fastpath::guards::GuardCategory::MediaOsDomain
                                            | fastpath::guards::GuardCategory::AdvancedMixedLong
                                    )
                                {
                                    early_exit_reason = Some("streaming_early_exit_guard");
                                }

                                let max_speech = if post_wake_eval.is_some() {
                                    FP_MAX_POST_WAKE_SPEECH_SAMPLES
                                } else {
                                    FP_MAX_OPEN_SPEECH_SAMPLES
                                };
                                if early_exit_reason.is_none() {
                                    if silence_samples >= FP_SILENCE_END_SAMPLES {
                                        finalize_now = true;
                                    } else if speech_samples >= max_speech {
                                        // NEVER truncate mid-speech and guess a FastPathHit!
                                        fail_closed_miss_reason =
                                            Some("utterance_exceeded_fastpath_window");
                                    }
                                }
                            }

                            if early_exit_reason.is_some()
                                || finalize_now
                                || fail_closed_miss_reason.is_some()
                            {
                                utt_seq += 1;
                                let rewind_16k = post_wake_eval
                                    .map(|(_, _, rw, _)| rw)
                                    .unwrap_or(segment_start_16k);
                                let utt_id = if mode == CaptureMode::CascadedCall
                                    && !casc_utt_id.is_empty()
                                {
                                    casc_utt_id.clone()
                                } else if let Some((wseq, _, _, _)) = post_wake_eval {
                                    format!("wake-{wseq}-{utt_seq}")
                                } else {
                                    format!("fp-{utt_seq}")
                                };

                                if let Some(reason) = early_exit_reason {
                                    emitted_event = Some((
                                        FastPathAudioEvent {
                                            kind: "fastpath_miss".into(),
                                            utterance_id: utt_id,
                                            top_k_json: "[]".into(),
                                            early_exit: true,
                                            rewind_from_sample_16k: rewind_16k,
                                            generation,
                                            reason: reason.into(),
                                            ..Default::default()
                                        },
                                        Some(false),
                                    ));
                                } else if let Some(reason) = fail_closed_miss_reason {
                                    emitted_event = Some((
                                        FastPathAudioEvent {
                                            kind: "fastpath_miss".into(),
                                            utterance_id: utt_id,
                                            top_k_json: "[]".into(),
                                            early_exit: false,
                                            rewind_from_sample_16k: rewind_16k,
                                            generation,
                                            reason: reason.into(),
                                            ..Default::default()
                                        },
                                        Some(false),
                                    ));
                                } else if let (Some(fe), Some(m)) =
                                    (frontend.as_mut(), model_opt.as_ref())
                                {
                                    for tok in fe.flush_and_reset() {
                                        token_ids.push(tok);
                                        token_steps.push(m.step_token(&mut slfp_state, tok));
                                    }
                                    let drained = std::mem::take(&mut token_steps);
                                    let utt_out = m.finalize_utterance(drained);
                                    let mut dec = fastpath::evaluate_utterance_output(
                                        &utt_out,
                                        &index_snap,
                                        &utt_id,
                                        rewind_16k,
                                        generation,
                                        None,
                                    );
                                    // Open-session double-execution guard: if FastPathHold already
                                    // released audio to Doubao cloud, never fire a duplicate Hit
                                    // (EmergencyStop still executes immediately!).
                                    if mode == CaptureMode::RealtimeCapture
                                        && post_wake_eval.is_none()
                                        && hold_timed_out
                                        && dec.kind == fastpath::FastPathDecisionKind::Hit
                                    {
                                        dec.kind = fastpath::FastPathDecisionKind::Miss;
                                        dec.reason =
                                            "fastpath_hold_already_flushed_to_cloud".to_owned();
                                    }
                                    let drop_hold = match dec.kind {
                                        fastpath::FastPathDecisionKind::Hit
                                        | fastpath::FastPathDecisionKind::EmergencyStop => {
                                            Some(true)
                                        }
                                        fastpath::FastPathDecisionKind::Enrich
                                        | fastpath::FastPathDecisionKind::Miss => Some(false),
                                    };
                                    emitted_event = Some((
                                        FastPathAudioEvent {
                                            kind: dec.kind.as_str().to_owned(),
                                            utterance_id: dec.utterance_id,
                                            action_kind: dec.action_kind,
                                            entity_id: dec.entity_id,
                                            control_id: dec.control_id,
                                            value_json: dec.value_json,
                                            top_k_json: dec.top_k_json,
                                            confidence: dec.confidence,
                                            early_exit: dec.early_exit,
                                            rewind_from_sample_16k: dec.rewind_from_sample_16k,
                                            generation: dec.generation,
                                            reason: dec.reason,
                                        },
                                        drop_hold,
                                    ));
                                }

                                let was_mid_speech_abort = early_exit_reason.is_some()
                                    || matches!(
                                        fail_closed_miss_reason,
                                        Some("utterance_exceeded_fastpath_window")
                                    );
                                let was_post_wake = post_wake_eval.is_some();
                                if was_post_wake {
                                    clear_standby_eval = true;
                                } else if mode == CaptureMode::RealtimeCapture {
                                    settled_open_turn = true;
                                }
                                post_wake_eval = None;
                                reset_segment(
                                    &mut silero_vad,
                                    &mut energy_vad,
                                    &mut frontend,
                                    &mut slfp_state,
                                    &mut token_steps,
                                    &mut token_ids,
                                    &mut pending_i16,
                                    &mut preroll_frames,
                                    &mut in_speech,
                                    &mut speech_samples,
                                    &mut silence_samples,
                                    &mut post_wake_wait_samples,
                                );
                                if was_mid_speech_abort && !was_post_wake {
                                    drain_until_silence = true;
                                }
                                break;
                            }
                        }

                        if offset > 0 && emitted_event.is_none() {
                            pending_i16.drain(..offset);
                            pending_start_16k += offset as u64;
                        }
                    }

                    if (emitted_event.is_some()
                        || !local_chunks.is_empty()
                        || clear_standby_eval
                        || settled_open_turn)
                        && let Ok(mut state) = shared.lock()
                    {
                        if clear_standby_eval {
                            state.fastpath_standby_eval_active = false;
                        }
                        if let Some((mut ev, drop_hold)) = emitted_event {
                            // Lock-time TOCTOU re-check: if the audio thread flushed FastPathHold
                            // to Doubao cloud while we were decoding, downgrade Hit -> Miss so
                            // cloud and local NEVER double-execute the same turn!
                            if mode == CaptureMode::RealtimeCapture
                                && ev.kind == "fastpath_hit"
                                && state.fastpath_hold_timed_out
                            {
                                ev.kind = "fastpath_miss".to_owned();
                                ev.reason = "fastpath_hold_already_flushed_to_cloud".to_owned();
                            }
                            if state.fastpath_hold
                                && let Some(drop) = drop_hold
                            {
                                state.clear_fastpath_hold(drop);
                            }
                            state.push_fastpath_event(ev);
                        }
                        if settled_open_turn {
                            state.fastpath_hold_timed_out = false;
                        }
                        state.recycle_fastpath_chunks(local_chunks.drain(..).map(|(b, _)| b));
                    }
                }
            })
            .map_err(|_| "fastpath.init:ERR_THREAD_SPAWN:Cannot start FastPath worker")?;

        Ok(Self {
            stop,
            thread: Some(thread),
        })
    }

    fn stop(&mut self, shared: &SharedAudio, active_shared: &Arc<Mutex<SharedAudio>>) {
        self.stop.store(true, Ordering::Release);
        if let Ok(state) = shared.lock() {
            state.fastpath_notify.notify_all();
        }
        if let Ok(active) = active_shared.lock()
            && !Arc::ptr_eq(&*active, shared)
            && let Ok(state) = active.lock()
        {
            state.fastpath_notify.notify_all();
        }
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}
