//! Local ASR runners: `SenseVoiceRunner` (90s idle unload) and `StreamingAsrRunner` (50-frame drop-newest).

use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, atomic::{AtomicBool, AtomicU64, Ordering}, mpsc},
    thread::{self, JoinHandle},
    time::Duration,
};

pub const SENSEVOICE_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
pub const MAX_STREAMING_FRAMES: usize = 50; // 1 second at 20 ms/frame

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamingPartial {
    pub text: String,
    pub is_endpoint: bool,
}

pub fn asr_error(code: &str, msg: impl std::fmt::Display) -> String {
    format!("asr.local:{code}:{msg}")
}

pub fn parse_wav_or_pcm16(bytes: &[u8], sample_rate: u32) -> Result<(u32, Vec<f32>), String> {
    if bytes.is_empty() {
        return Err(asr_error("ERR_AUDIO_EMPTY", "Audio buffer is empty"));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        let (mut pos, mut ch, mut rate, mut bits, mut tag) = (12usize, 0u16, 0u32, 0u16, 0u16);
        let mut data: Option<&[u8]> = None;
        while pos + 8 <= bytes.len() {
            let id = &bytes[pos..pos + 4];
            let len = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
            pos += 8;
            if pos + len > bytes.len() {
                return Err(asr_error("ERR_AUDIO_FORMAT", "Truncated WAV chunk"));
            }
            let body = &bytes[pos..pos + len];
            if id == b"fmt " && body.len() >= 16 {
                tag = u16::from_le_bytes([body[0], body[1]]);
                ch = u16::from_le_bytes([body[2], body[3]]);
                rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
                bits = u16::from_le_bytes([body[14], body[15]]);
            } else if id == b"data" {
                data = Some(body);
                break;
            }
            pos += len + (len & 1);
        }
        if tag != 1 || bits != 16 || ch == 0 || rate == 0 {
            return Err(asr_error("ERR_AUDIO_FORMAT", format!("Unsupported WAV tag={tag} bits={bits} ch={ch} sr={rate}")));
        }
        let pcm = data.ok_or_else(|| asr_error("ERR_AUDIO_FORMAT", "WAV missing data chunk"))?;
        return Ok((rate, pcm16_to_mono_f32(pcm, ch as usize)?));
    }
    if sample_rate == 0 {
        return Err(asr_error("ERR_AUDIO_FORMAT", "Sample rate must be positive"));
    }
    Ok((sample_rate, pcm16_to_mono_f32(bytes, 1)?))
}

fn pcm16_to_mono_f32(bytes: &[u8], channels: usize) -> Result<Vec<f32>, String> {
    let stride = channels * 2;
    if bytes.len() % stride != 0 {
        return Err(asr_error("ERR_AUDIO_FORMAT", "PCM16 buffer is misaligned"));
    }
    let mut out = Vec::with_capacity(bytes.len() / stride);
    for frame in bytes.chunks_exact(stride) {
        let mut sum = 0.0f32;
        for c in 0..channels {
            sum += i16::from_le_bytes([frame[c * 2], frame[c * 2 + 1]]) as f32 / 32768.0;
        }
        out.push(sum / channels as f32);
    }
    Ok(out)
}

pub fn strip_sensevoice_tags(raw: &str) -> String {
    let (mut out, mut rest) = (String::with_capacity(raw.len()), raw);
    while let Some(start) = rest.find("<|") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 2..].find("|>") {
            rest = &rest[start + 4 + end..];
        } else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

pub trait SenseVoiceBackend: Send {
    fn decode(&mut self, sample_rate: u32, samples: &[f32]) -> Result<String, String>;
}

type SenseVoiceLoader = Arc<dyn Fn(&Path) -> Result<Box<dyn SenseVoiceBackend>, String> + Send + Sync>;

enum SenseVoiceMsg {
    SetDir(Option<PathBuf>),
    Transcribe { wav_or_pcm: Vec<u8>, sample_rate: u32, reply: mpsc::Sender<Result<String, String>> },
    Shutdown,
}

struct SenseVoiceQueue {
    items: VecDeque<SenseVoiceMsg>,
    loaded: bool,
}

pub struct SenseVoiceRunner {
    queue: Arc<(Mutex<SenseVoiceQueue>, Condvar)>,
    worker: Option<JoinHandle<()>>,
}

impl SenseVoiceRunner {
    pub fn new() -> Self {
        Self::with_loader(SENSEVOICE_IDLE_TIMEOUT, Arc::new(mobile::load_sensevoice))
    }

    pub fn with_loader(idle_timeout: Duration, loader: SenseVoiceLoader) -> Self {
        let pair = Arc::new((Mutex::new(SenseVoiceQueue { items: VecDeque::new(), loaded: false }), Condvar::new()));
        let wp = pair.clone();
        let worker = thread::Builder::new()
            .name("looi-sensevoice".into())
            .spawn(move || Self::worker_loop(wp, idle_timeout, loader))
            .ok();
        Self { queue: pair, worker }
    }

    pub fn set_model_dir(&self, dir: Option<PathBuf>) {
        let (lock, cv) = &*self.queue;
        if let Ok(mut g) = lock.lock() {
            g.items.push_back(SenseVoiceMsg::SetDir(dir));
            cv.notify_one();
        }
    }

    pub fn is_loaded(&self) -> bool {
        self.queue.0.lock().map(|g| g.loaded).unwrap_or(false)
    }

    pub fn transcribe(&self, wav_or_pcm: Vec<u8>, sample_rate: u32) -> Result<String, String> {
        let (tx, rx) = mpsc::channel();
        {
            let (lock, cv) = &*self.queue;
            let mut g = lock.lock().map_err(|_| asr_error("ERR_LOCK_POISONED", "SenseVoice queue unavailable"))?;
            g.items.push_back(SenseVoiceMsg::Transcribe { wav_or_pcm, sample_rate, reply: tx });
            cv.notify_one();
        }
        rx.recv().map_err(|_| asr_error("ERR_WORKER_STOPPED", "SenseVoice worker stopped"))?
    }

    fn worker_loop(pair: Arc<(Mutex<SenseVoiceQueue>, Condvar)>, idle: Duration, loader: SenseVoiceLoader) {
        let (lock, cv) = &*pair;
        let (mut dir, mut loaded): (Option<PathBuf>, Option<Box<dyn SenseVoiceBackend>>) = (None, None);
        loop {
            let msg = {
                let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
                g.loaded = loaded.is_some();
                while g.items.is_empty() {
                    if loaded.is_some() {
                        let (ng, to) = cv.wait_timeout(g, idle).unwrap_or_else(|e| e.into_inner());
                        g = ng;
                        if to.timed_out() && g.items.is_empty() {
                            loaded = None;
                            g.loaded = false;
                        }
                    } else {
                        g = cv.wait(g).unwrap_or_else(|e| e.into_inner());
                    }
                }
                g.items.pop_front().unwrap()
            };
            match msg {
                SenseVoiceMsg::Shutdown => break,
                SenseVoiceMsg::SetDir(next) => if next != dir { dir = next; loaded = None; },
                SenseVoiceMsg::Transcribe { wav_or_pcm, sample_rate, reply } => {
                    let res = (|| -> Result<String, String> {
                        let (rate, samples) = parse_wav_or_pcm16(&wav_or_pcm, sample_rate)?;
                        if loaded.is_none() {
                            let d = dir.as_deref().ok_or_else(|| asr_error("ERR_MODEL_DIR_UNSET", "SenseVoice model directory is not configured"))?;
                            loaded = Some(loader(d)?);
                        }
                        loaded.as_mut().unwrap().decode(rate, &samples).map(|t| strip_sensevoice_tags(&t))
                    })();
                    if let Ok(mut g) = lock.lock() { g.loaded = loaded.is_some(); }
                    let _ = reply.send(res);
                }
            }
        }
    }
}

impl Drop for SenseVoiceRunner {
    fn drop(&mut self) {
        let (lock, cv) = &*self.queue;
        if let Ok(mut g) = lock.lock() { g.items.push_back(SenseVoiceMsg::Shutdown); cv.notify_one(); }
        if let Some(w) = self.worker.take() { let _ = w.join(); }
    }
}
/// Bounded 50-frame (1s) streaming queue that drops NEWEST incoming frames on overflow.
pub struct BoundedFrameQueue { frames: VecDeque<Vec<f32>>, capacity: usize, dropped_newest: u64, stopped: bool }
impl BoundedFrameQueue {
    pub fn new(capacity: usize) -> Self { Self { frames: VecDeque::with_capacity(capacity), capacity, dropped_newest: 0, stopped: false } }
    pub fn push_drop_newest(&mut self, frame: Vec<f32>) -> bool {
        if self.stopped || self.frames.len() >= self.capacity { self.dropped_newest += 1; return false; }
        self.frames.push_back(frame); true
    }
    pub fn pop(&mut self) -> Option<Vec<f32>> { self.frames.pop_front() }
    pub fn len(&self) -> usize { self.frames.len() }
    pub fn dropped_newest(&self) -> u64 { self.dropped_newest }
}

pub trait StreamingBackend: Send {
    fn accept_and_decode(&mut self, samples: &[f32]) -> Result<Option<StreamingPartial>, String>;
    #[allow(dead_code)]
    fn reset(&mut self);
}

pub struct StreamingAsrRunner {
    queue: Arc<(Mutex<BoundedFrameQueue>, Condvar)>,
    dropped_counter: Arc<AtomicU64>,
    running: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl StreamingAsrRunner {
    pub fn start(dir: &Path, on_partial: impl Fn(StreamingPartial) + Send + Sync + 'static) -> Result<Self, String> {
        Ok(Self::with_backend(Box::new(mobile::load_zipformer(dir)?), on_partial))
    }

    pub fn with_backend(mut backend: Box<dyn StreamingBackend>, on_partial: impl Fn(StreamingPartial) + Send + Sync + 'static) -> Self {
        let pair = Arc::new((Mutex::new(BoundedFrameQueue::new(MAX_STREAMING_FRAMES)), Condvar::new()));
        let dropped_counter = Arc::new(AtomicU64::new(0));
        let running = Arc::new(AtomicBool::new(true));
        let (wp, wd, wr) = (pair.clone(), dropped_counter.clone(), running.clone());
        let worker = thread::Builder::new()
            .name("looi-streaming-asr".into())
            .spawn(move || {
                let (lock, cv) = &*wp;
                while wr.load(Ordering::Acquire) {
                    let frame = {
                        let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
                        while g.len() == 0 && !g.stopped && wr.load(Ordering::Acquire) {
                            g = cv.wait(g).unwrap_or_else(|e| e.into_inner());
                        }
                        if g.stopped || !wr.load(Ordering::Acquire) { break; }
                        g.pop()
                    };
                    if let Some(frame) = frame {
                        if let Ok(Some(partial)) = backend.accept_and_decode(&frame) { on_partial(partial); }
                        if let Ok(g) = lock.lock() { wd.store(g.dropped_newest(), Ordering::Release); }
                    }
                }
            })
            .ok();
        Self { queue: pair, dropped_counter, running, worker }
    }

    pub fn push_pcm16(&self, bytes: &[u8]) -> bool {
        let Ok(samples) = pcm16_to_mono_f32(bytes, 1) else { return false };
        if samples.is_empty() { return false; }
        let (lock, cv) = &*self.queue;
        let Ok(mut g) = lock.lock() else { return false };
        let ok = g.push_drop_newest(samples);
        self.dropped_counter.store(g.dropped_newest(), Ordering::Release);
        if ok { cv.notify_one(); }
        ok
    }

    pub fn dropped_newest(&self) -> u64 { self.dropped_counter.load(Ordering::Acquire) }
}

impl Drop for StreamingAsrRunner {
    fn drop(&mut self) {
        self.running.store(false, Ordering::Release);
        let (lock, cv) = &*self.queue;
        if let Ok(mut g) = lock.lock() { g.stopped = true; cv.notify_all(); }
        if let Some(w) = self.worker.take() { let _ = w.join(); }
    }
}

#[cfg(any(target_os = "ios", target_os = "android"))]
mod mobile {
    use super::*;
    use std::ffi::{CStr, CString, c_char, c_void};

    #[repr(C)] #[derive(Clone, Copy)] struct FeatureConfig { sample_rate: i32, feature_dim: i32 }
    #[repr(C)] #[derive(Clone, Copy)] struct Hr { dict_dir: *const c_char, lexicon: *const c_char, rule_fsts: *const c_char }
    #[repr(C)] #[derive(Clone, Copy)] struct Transducer { encoder: *const c_char, decoder: *const c_char, joiner: *const c_char }
    #[repr(C)] #[derive(Clone, Copy)] struct Single { model: *const c_char }
    #[repr(C)] #[derive(Clone, Copy)] struct Dual { encoder: *const c_char, decoder: *const c_char }
    #[repr(C)] #[derive(Clone, Copy)] struct Whisper { encoder: *const c_char, decoder: *const c_char, language: *const c_char, task: *const c_char, tail: i32, tok_ts: i32, seg_ts: i32 }
    #[repr(C)] #[derive(Clone, Copy)] struct SenseVoice { model: *const c_char, language: *const c_char, use_itn: i32 }
    #[repr(C)] #[derive(Clone, Copy)] struct Moonshine { pre: *const c_char, enc: *const c_char, uncached: *const c_char, cached: *const c_char, merged: *const c_char }
    #[repr(C)] #[derive(Clone, Copy)] struct Canary { enc: *const c_char, dec: *const c_char, src: *const c_char, tgt: *const c_char, pnc: i32 }
    #[repr(C)] #[derive(Clone, Copy)] struct FunasrNano { ea: *const c_char, llm: *const c_char, emb: *const c_char, tok: *const c_char, sp: *const c_char, up: *const c_char, mnt: i32, temp: f32, tp: f32, seed: i32, lang: *const c_char, itn: i32, hw: *const c_char }
    #[repr(C)] #[derive(Clone, Copy)] struct Qwen3Asr { cf: *const c_char, enc: *const c_char, dec: *const c_char, tok: *const c_char, mtl: i32, mnt: i32, temp: f32, tp: f32, seed: i32, hw: *const c_char }
    #[repr(C)] #[derive(Clone, Copy)] struct Cohere { enc: *const c_char, dec: *const c_char, lang: *const c_char, punct: i32, itn: i32 }
    #[repr(C)] #[derive(Clone, Copy)] struct OfflineModelConfig { transducer: Transducer, paraformer: Single, nemo_ctc: Single, whisper: Whisper, tdnn: Single, tokens: *const c_char, num_threads: i32, debug: i32, provider: *const c_char, model_type: *const c_char, modeling_unit: *const c_char, bpe_vocab: *const c_char, telespeech_ctc: *const c_char, sense_voice: SenseVoice, moonshine: Moonshine, fire_red_asr: Dual, dolphin: Single, zipformer_ctc: Single, canary: Canary, wenet_ctc: Single, omnilingual: Single, medasr: Single, funasr_nano: FunasrNano, fire_red_asr_ctc: Single, qwen3_asr: Qwen3Asr, cohere_transcribe: Cohere }
    #[repr(C)] #[derive(Clone, Copy)] struct OfflineLm { model: *const c_char, scale: f32 }
    #[repr(C)] #[derive(Clone, Copy)] struct CtcFst { graph: *const c_char, max_active: i32 }
    #[repr(C)] #[derive(Clone, Copy)] struct OfflineRecognizerConfig { feat_config: FeatureConfig, model_config: OfflineModelConfig, lm_config: OfflineLm, decoding_method: *const c_char, max_active_paths: i32, hotwords_file: *const c_char, hotwords_score: f32, rule_fsts: *const c_char, rule_fars: *const c_char, blank_penalty: f32, hr: Hr, ctc_fst_decoder_config: CtcFst }
    #[repr(C)] #[derive(Clone, Copy)] struct OnlineModelConfig { transducer: Transducer, paraformer: Dual, zipformer2_ctc: Single, tokens: *const c_char, num_threads: i32, provider: *const c_char, debug: i32, model_type: *const c_char, modeling_unit: *const c_char, bpe_vocab: *const c_char, tokens_buf: *const c_char, tokens_buf_size: i32, nemo_ctc: Single, t_one_ctc: Single }
    #[repr(C)] #[derive(Clone, Copy)] struct OnlineRecognizerConfig { feat_config: FeatureConfig, model_config: OnlineModelConfig, decoding_method: *const c_char, max_active_paths: i32, enable_endpoint: i32, r1: f32, r2: f32, r3: f32, hotwords_file: *const c_char, hotwords_score: f32, ctc_fst: CtcFst, rule_fsts: *const c_char, rule_fars: *const c_char, blank_penalty: f32, hotwords_buf: *const c_char, hotwords_buf_size: i32, hr: Hr }
    #[repr(C)] struct AsrResult { text: *const c_char }
    unsafe extern "C" {
        fn SherpaOnnxCreateOfflineRecognizer(c: *const OfflineRecognizerConfig) -> *const c_void;
        fn SherpaOnnxDestroyOfflineRecognizer(r: *const c_void);
        fn SherpaOnnxCreateOfflineStream(r: *const c_void) -> *const c_void;
        fn SherpaOnnxDestroyOfflineStream(s: *const c_void);
        fn SherpaOnnxAcceptWaveformOffline(s: *const c_void, sr: i32, samples: *const f32, n: i32);
        fn SherpaOnnxDecodeOfflineStream(r: *const c_void, s: *const c_void);
        fn SherpaOnnxGetOfflineStreamResult(s: *const c_void) -> *const AsrResult;
        fn SherpaOnnxDestroyOfflineRecognizerResult(r: *const AsrResult);
        fn SherpaOnnxCreateOnlineRecognizer(c: *const OnlineRecognizerConfig) -> *const c_void;
        fn SherpaOnnxDestroyOnlineRecognizer(r: *const c_void);
        fn SherpaOnnxCreateOnlineStream(r: *const c_void) -> *const c_void;
        fn SherpaOnnxDestroyOnlineStream(s: *const c_void);
        fn SherpaOnnxOnlineStreamAcceptWaveform(s: *const c_void, sr: i32, samples: *const f32, n: i32);
        fn SherpaOnnxIsOnlineStreamReady(r: *const c_void, s: *const c_void) -> i32;
        fn SherpaOnnxDecodeOnlineStream(r: *const c_void, s: *const c_void);
        fn SherpaOnnxGetOnlineStreamResult(r: *const c_void, s: *const c_void) -> *const AsrResult;
        fn SherpaOnnxDestroyOnlineRecognizerResult(r: *const AsrResult);
        fn SherpaOnnxOnlineStreamIsEndpoint(r: *const c_void, s: *const c_void) -> i32;
        fn SherpaOnnxOnlineStreamReset(r: *const c_void, s: *const c_void);
    }
    fn c_path(p: &Path) -> Result<CString, String> {
        if !p.is_file() { return Err(asr_error("ERR_MODEL_MISSING", format!("Missing file {}", p.display()))); }
        CString::new(p.to_string_lossy().as_bytes()).map_err(|_| asr_error("ERR_MODEL_PATH", "Invalid model path"))
    }
    pub struct SherpaSenseVoice { recognizer: *const c_void }
    unsafe impl Send for SherpaSenseVoice {}
    impl Drop for SherpaSenseVoice { fn drop(&mut self) { unsafe { SherpaOnnxDestroyOfflineRecognizer(self.recognizer) }; } }
    impl SenseVoiceBackend for SherpaSenseVoice {
        fn decode(&mut self, sr: u32, samples: &[f32]) -> Result<String, String> {
            unsafe {
                let s = SherpaOnnxCreateOfflineStream(self.recognizer);
                if s.is_null() { return Err(asr_error("ERR_STREAM_CREATE", "SherpaOnnxCreateOfflineStream failed")); }
                SherpaOnnxAcceptWaveformOffline(s, sr as i32, samples.as_ptr(), samples.len() as i32);
                SherpaOnnxDecodeOfflineStream(self.recognizer, s);
                let r = SherpaOnnxGetOfflineStreamResult(s);
                let txt = if !r.is_null() && !(*r).text.is_null() { CStr::from_ptr((*r).text).to_string_lossy().into_owned() } else { String::new() };
                if !r.is_null() { SherpaOnnxDestroyOfflineRecognizerResult(r); }
                SherpaOnnxDestroyOfflineStream(s);
                Ok(txt)
            }
        }
    }
    pub fn load_sensevoice(dir: &Path) -> Result<Box<dyn SenseVoiceBackend>, String> {
        let (model, tokens) = (c_path(&dir.join("model.int8.onnx"))?, c_path(&dir.join("tokens.txt"))?);
        let mut cfg: OfflineRecognizerConfig = unsafe { std::mem::zeroed() };
        cfg.feat_config = FeatureConfig { sample_rate: 16000, feature_dim: 80 };
        cfg.model_config.sense_voice = SenseVoice { model: model.as_ptr(), language: c"auto".as_ptr(), use_itn: 1 };
        cfg.model_config.tokens = tokens.as_ptr();
        cfg.model_config.num_threads = 2;
        cfg.model_config.provider = c"cpu".as_ptr();
        cfg.decoding_method = c"greedy_search".as_ptr();
        let recognizer = unsafe { SherpaOnnxCreateOfflineRecognizer(&cfg) };
        if recognizer.is_null() { return Err(asr_error("ERR_INIT_FAILED", "Failed to load SenseVoiceSmall INT8")); }
        Ok(Box::new(SherpaSenseVoice { recognizer }))
    }
    pub struct SherpaZipformer { recognizer: *const c_void, stream: *const c_void, last_text: String }
    unsafe impl Send for SherpaZipformer {}
    impl Drop for SherpaZipformer {
        fn drop(&mut self) { unsafe { SherpaOnnxDestroyOnlineStream(self.stream); SherpaOnnxDestroyOnlineRecognizer(self.recognizer); } }
    }
    impl StreamingBackend for SherpaZipformer {
        fn reset(&mut self) { self.last_text.clear(); unsafe { SherpaOnnxOnlineStreamReset(self.recognizer, self.stream) }; }
        fn accept_and_decode(&mut self, samples: &[f32]) -> Result<Option<StreamingPartial>, String> {
            unsafe {
                SherpaOnnxOnlineStreamAcceptWaveform(self.stream, 16000, samples.as_ptr(), samples.len() as i32);
                while SherpaOnnxIsOnlineStreamReady(self.recognizer, self.stream) != 0 { SherpaOnnxDecodeOnlineStream(self.recognizer, self.stream); }
                let r = SherpaOnnxGetOnlineStreamResult(self.recognizer, self.stream);
                let txt = if !r.is_null() && !(*r).text.is_null() { CStr::from_ptr((*r).text).to_string_lossy().trim().to_string() } else { String::new() };
                if !r.is_null() { SherpaOnnxDestroyOnlineRecognizerResult(r); }
                let ep = SherpaOnnxOnlineStreamIsEndpoint(self.recognizer, self.stream) != 0;
                if ep { self.last_text.clear(); SherpaOnnxOnlineStreamReset(self.recognizer, self.stream); return Ok(if txt.is_empty() { None } else { Some(StreamingPartial { text: txt, is_endpoint: true }) }); }
                if txt != self.last_text && !txt.is_empty() { self.last_text = txt.clone(); return Ok(Some(StreamingPartial { text: txt, is_endpoint: false })); }
                Ok(None)
            }
        }
    }
    pub fn load_zipformer(dir: &Path) -> Result<SherpaZipformer, String> {
        let enc = c_path(&dir.join("encoder-epoch-99-avg-1.int8.onnx"))?;
        let dec = c_path(&dir.join("decoder-epoch-99-avg-1.int8.onnx"))?;
        let join = c_path(&dir.join("joiner-epoch-99-avg-1.int8.onnx"))?;
        let tok = c_path(&dir.join("tokens.txt"))?;
        let mut cfg: OnlineRecognizerConfig = unsafe { std::mem::zeroed() };
        cfg.feat_config = FeatureConfig { sample_rate: 16000, feature_dim: 80 };
        cfg.model_config.transducer = Transducer { encoder: enc.as_ptr(), decoder: dec.as_ptr(), joiner: join.as_ptr() };
        cfg.model_config.tokens = tok.as_ptr();
        cfg.model_config.num_threads = 1;
        cfg.model_config.provider = c"cpu".as_ptr();
        cfg.decoding_method = c"greedy_search".as_ptr();
        cfg.enable_endpoint = 1; cfg.r1 = 2.4; cfg.r2 = 1.2; cfg.r3 = 20.0;
        let rec = unsafe { SherpaOnnxCreateOnlineRecognizer(&cfg) };
        if rec.is_null() { return Err(asr_error("ERR_INIT_FAILED", "Failed to load Streaming Zipformer")); }
        let stream = unsafe { SherpaOnnxCreateOnlineStream(rec) };
        if stream.is_null() { unsafe { SherpaOnnxDestroyOnlineRecognizer(rec) }; return Err(asr_error("ERR_STREAM_CREATE", "Failed to create online ASR stream")); }
        Ok(SherpaZipformer { recognizer: rec, stream, last_text: String::new() })
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod mobile {
    use super::*;
    pub struct SherpaZipformer;
    impl StreamingBackend for SherpaZipformer {
        fn accept_and_decode(&mut self, _: &[f32]) -> Result<Option<StreamingPartial>, String> { Ok(None) }
        fn reset(&mut self) {}
    }
    pub fn load_sensevoice(_: &Path) -> Result<Box<dyn SenseVoiceBackend>, String> { Err(asr_error("ERR_UNSUPPORTED_PLATFORM", "Local SenseVoice requires iOS or Android")) }
    pub fn load_zipformer(_: &Path) -> Result<SherpaZipformer, String> { Err(asr_error("ERR_UNSUPPORTED_PLATFORM", "Streaming Zipformer requires iOS or Android")) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct SlowStreamingBackend {
        seen: Arc<Mutex<Vec<f32>>>,
        started: Option<mpsc::Sender<()>>,
        gate: mpsc::Receiver<()>,
        decoded_tx: mpsc::Sender<()>,
    }
    impl StreamingBackend for SlowStreamingBackend {
        fn accept_and_decode(&mut self, samples: &[f32]) -> Result<Option<StreamingPartial>, String> {
            if let Some(tx) = self.started.take() { let _ = tx.send(()); }
            let _ = self.gate.recv();
            self.seen.lock().unwrap().push(samples[0]);
            let _ = self.decoded_tx.send(());
            Ok(Some(StreamingPartial { text: format!("s{}", samples[0] as i32), is_endpoint: false }))
        }
        fn reset(&mut self) {}
    }

    #[test]
    fn streaming_asr_50_frame_queue_drops_newest_on_overflow() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (started_tx, started_rx) = mpsc::channel();
        let (tx, rx) = mpsc::sync_channel::<()>(100);
        let (decoded_tx, decoded_rx) = mpsc::channel();
        let runner = StreamingAsrRunner::with_backend(
            Box::new(SlowStreamingBackend { seen: seen.clone(), started: Some(started_tx), gate: rx, decoded_tx }),
            |_| {},
        );
        assert!(runner.push_pcm16(&1000i16.to_le_bytes().repeat(320)));
        started_rx.recv().unwrap();
        for i in 1..=65i16 {
            let accepted = runner.push_pcm16(&i.to_le_bytes().repeat(320));
            if i <= 50 { assert!(accepted, "frame {i} should fit in 50-frame queue"); }
            else { assert!(!accepted, "frame {i} (>50) must drop NEWEST"); }
        }
        assert_eq!(runner.dropped_newest(), 15);
        for _ in 0..51 { let _ = tx.send(()); }
        for _ in 0..51 { decoded_rx.recv_timeout(Duration::from_secs(2)).unwrap(); }
        drop(runner);
        let decoded = seen.lock().unwrap();
        assert_eq!(decoded.len(), 51);
        assert!((decoded[0] * 32768.0 - 1000.0).abs() < 0.1);
        assert!((decoded[1] * 32768.0 - 1.0).abs() < 0.1);
        assert!((decoded[50] * 32768.0 - 50.0).abs() < 0.1, "oldest 50 queued frames preserved; newest dropped");
    }

    #[test]
    fn sensevoice_idle_unload_lazy_reload_and_error_format() {
        let loads = Arc::new(AtomicUsize::new(0));
        let loads_c = loads.clone();
        struct EchoAsr;
        impl SenseVoiceBackend for EchoAsr {
            fn decode(&mut self, _: u32, _: &[f32]) -> Result<String, String> { Ok("<|zh|><|NEUTRAL|>你好世界。".into()) }
        }
        let runner = SenseVoiceRunner::with_loader(Duration::from_millis(60), Arc::new(move |_| {
            loads_c.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(EchoAsr))
        }));
        let err = runner.transcribe(vec![0; 640], 16000).unwrap_err();
        assert!(err.starts_with("asr.local:ERR_MODEL_DIR_UNSET:"), "got {err}");
        runner.set_model_dir(Some(PathBuf::from("/tmp/sv")));
        assert_eq!(runner.transcribe(vec![0; 640], 16000).unwrap(), "你好世界。");
        assert!(runner.is_loaded());
        assert_eq!(loads.load(Ordering::SeqCst), 1);
        thread::sleep(Duration::from_millis(140));
        assert!(!runner.is_loaded(), "model should unload after idle timeout");
        assert_eq!(runner.transcribe(vec![0; 640], 16000).unwrap(), "你好世界。");
        assert_eq!(loads.load(Ordering::SeqCst), 2, "should lazily reload on next request");
    }
}
