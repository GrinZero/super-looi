//! Pretrained Streaming Phoneme Frontend seam (`PhonemeFrontend`).
//!
//! On iOS/Android, wraps the **already-bundled** 3M bilingual Zipformer Transducer
//! (`sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20`, 0 extra APK/IPA bytes!) running as a
//! low-latency streaming `SherpaOnnxOnlineRecognizer` (RTF ~0.016, 263 tone-marked ZH+EN phonemes).
//! On host/tests, supports deterministic injection for full streaming pipeline verification.

/// Streaming audio-to-263-phoneme frontend seam.
pub trait PhonemeFrontend: Send {
    /// Feeds 16 kHz mono PCM16 samples and returns any newly emitted 263-vocab phoneme token IDs.
    fn accept_pcm16(&mut self, samples: &[i16]) -> Vec<u16>;

    /// Pads trailing silence, flushes remaining transducer frames, returns any final newly emitted
    /// phoneme IDs, and resets the stream cleanly for the next utterance.
    fn flush_and_reset(&mut self) -> Vec<u16>;

    /// Resets streaming acoustic state without emitting tokens.
    fn reset(&mut self);
}

#[cfg(any(target_os = "ios", target_os = "android"))]
#[repr(C)]
pub(crate) struct SherpaOnlineResult {
    pub(crate) text: *const std::ffi::c_char,
    pub(crate) tokens: *const std::ffi::c_char,
    pub(crate) tokens_arr: *const *const std::ffi::c_char,
    pub(crate) timestamps: *const f32,
    pub(crate) count: i32,
    pub(crate) json: *const std::ffi::c_char,
}

#[cfg(any(target_os = "ios", target_os = "android"))]
mod mobile {
    use super::{PhonemeFrontend, SherpaOnlineResult};
    use crate::audio::fastpath::vocab::vocab_id;
    use crate::audio::kws::ensure_bundled_zipformer_files;
    use std::{
        ffi::{CStr, CString, c_char, c_void},
        path::Path,
    };

    const INV_I16: f32 = 1.0 / 32768.0;
    const TAIL_PAD_SAMPLES: usize = 6_400; // 400ms @ 16 kHz flush tail

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct FeatureConfig {
        sample_rate: i32,
        feature_dim: i32,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Transducer {
        encoder: *const c_char,
        decoder: *const c_char,
        joiner: *const c_char,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Single {
        model: *const c_char,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Dual {
        encoder: *const c_char,
        decoder: *const c_char,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CtcFst {
        graph: *const c_char,
        max_active: i32,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Hr {
        dict_dir: *const c_char,
        lexicon: *const c_char,
        rule_fsts: *const c_char,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct OnlineModelConfig {
        transducer: Transducer,
        paraformer: Dual,
        zipformer2_ctc: Single,
        tokens: *const c_char,
        num_threads: i32,
        provider: *const c_char,
        debug: i32,
        model_type: *const c_char,
        modeling_unit: *const c_char,
        bpe_vocab: *const c_char,
        tokens_buf: *const c_char,
        tokens_buf_size: i32,
        nemo_ctc: Single,
        t_one_ctc: Single,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct OnlineRecognizerConfig {
        feat_config: FeatureConfig,
        model_config: OnlineModelConfig,
        decoding_method: *const c_char,
        max_active_paths: i32,
        enable_endpoint: i32,
        r1: f32,
        r2: f32,
        r3: f32,
        hotwords_file: *const c_char,
        hotwords_score: f32,
        ctc_fst: CtcFst,
        rule_fsts: *const c_char,
        rule_fars: *const c_char,
        blank_penalty: f32,
        hotwords_buf: *const c_char,
        hotwords_buf_size: i32,
        hr: Hr,
    }
    unsafe extern "C" {
        fn SherpaOnnxCreateOnlineRecognizer(c: *const OnlineRecognizerConfig) -> *const c_void;
        fn SherpaOnnxDestroyOnlineRecognizer(r: *const c_void);
        fn SherpaOnnxCreateOnlineStream(r: *const c_void) -> *const c_void;
        fn SherpaOnnxDestroyOnlineStream(s: *const c_void);
        fn SherpaOnnxOnlineStreamAcceptWaveform(
            s: *const c_void,
            sr: i32,
            samples: *const f32,
            n: i32,
        );
        fn SherpaOnnxOnlineStreamInputFinished(s: *const c_void);
        fn SherpaOnnxIsOnlineStreamReady(r: *const c_void, s: *const c_void) -> i32;
        fn SherpaOnnxDecodeOnlineStream(r: *const c_void, s: *const c_void);
        fn SherpaOnnxGetOnlineStreamResult(
            r: *const c_void,
            s: *const c_void,
        ) -> *const SherpaOnlineResult;
        fn SherpaOnnxDestroyOnlineRecognizerResult(r: *const SherpaOnlineResult);
        fn SherpaOnnxOnlineStreamReset(r: *const c_void, s: *const c_void);
    }

    pub struct SherpaPhonemeFrontend {
        recognizer: *const c_void,
        stream: *const c_void,
        emitted_count: usize,
        f32_buf: Vec<f32>,
    }

    unsafe impl Send for SherpaPhonemeFrontend {}

    impl SherpaPhonemeFrontend {
        pub fn from_cache_dir(dir: &Path) -> Result<Self, String> {
            let files = ensure_bundled_zipformer_files(dir)?;
            let enc = CString::new(files.encoder.to_string_lossy().as_bytes())
                .map_err(|_| "fastpath.frontend:ERR_PATH:Invalid encoder path".to_owned())?;
            let dec = CString::new(files.decoder.to_string_lossy().as_bytes())
                .map_err(|_| "fastpath.frontend:ERR_PATH:Invalid decoder path".to_owned())?;
            let join = CString::new(files.joiner.to_string_lossy().as_bytes())
                .map_err(|_| "fastpath.frontend:ERR_PATH:Invalid joiner path".to_owned())?;
            let tok = CString::new(files.tokens.to_string_lossy().as_bytes())
                .map_err(|_| "fastpath.frontend:ERR_PATH:Invalid tokens path".to_owned())?;

            let mut cfg: OnlineRecognizerConfig = unsafe { std::mem::zeroed() };
            cfg.feat_config = FeatureConfig {
                sample_rate: 16_000,
                feature_dim: 80,
            };
            cfg.model_config.transducer = Transducer {
                encoder: enc.as_ptr(),
                decoder: dec.as_ptr(),
                joiner: join.as_ptr(),
            };
            cfg.model_config.tokens = tok.as_ptr();
            cfg.model_config.num_threads = 1;
            cfg.model_config.provider = c"cpu".as_ptr();
            cfg.decoding_method = c"greedy_search".as_ptr();
            cfg.enable_endpoint = 0; // Silero VAD governs utterance boundaries cleanly

            let recognizer = unsafe { SherpaOnnxCreateOnlineRecognizer(&cfg) };
            if recognizer.is_null() {
                return Err(
                    "fastpath.frontend:ERR_INIT:Failed to initialize bundled 3M Zipformer recognizer"
                        .to_owned(),
                );
            }
            let stream = unsafe { SherpaOnnxCreateOnlineStream(recognizer) };
            if stream.is_null() {
                unsafe { SherpaOnnxDestroyOnlineRecognizer(recognizer) };
                return Err(
                    "fastpath.frontend:ERR_STREAM:Failed to create Zipformer online stream"
                        .to_owned(),
                );
            }
            Ok(Self {
                recognizer,
                stream,
                emitted_count: 0,
                f32_buf: Vec::with_capacity(8192),
            })
        }

        fn decode_new_tokens(&mut self) -> Vec<u16> {
            if self.stream.is_null() {
                return Vec::new();
            }
            unsafe {
                let mut decoded_any = false;
                while SherpaOnnxIsOnlineStreamReady(self.recognizer, self.stream) != 0 {
                    SherpaOnnxDecodeOnlineStream(self.recognizer, self.stream);
                    decoded_any = true;
                }
                if !decoded_any {
                    return Vec::new();
                }
                let res = SherpaOnnxGetOnlineStreamResult(self.recognizer, self.stream);
                if res.is_null() {
                    return Vec::new();
                }
                let count = usize::try_from((*res).count).unwrap_or(0);
                let mut delta = Vec::new();
                if count > self.emitted_count && !(*res).tokens_arr.is_null() {
                    let ptrs = std::slice::from_raw_parts((*res).tokens_arr, count);
                    for &tp in &ptrs[self.emitted_count..count] {
                        if !tp.is_null()
                            && let Ok(sym) = CStr::from_ptr(tp).to_str()
                            && let Some(id) = vocab_id(sym.trim())
                        {
                            delta.push(id);
                        }
                    }
                    self.emitted_count = count;
                }
                SherpaOnnxDestroyOnlineRecognizerResult(res);
                delta
            }
        }
    }

    impl PhonemeFrontend for SherpaPhonemeFrontend {
        fn accept_pcm16(&mut self, samples: &[i16]) -> Vec<u16> {
            if samples.is_empty() || self.stream.is_null() {
                return Vec::new();
            }
            self.f32_buf.clear();
            self.f32_buf.reserve(samples.len());
            for &s in samples {
                self.f32_buf.push(f32::from(s) * INV_I16);
            }
            unsafe {
                SherpaOnnxOnlineStreamAcceptWaveform(
                    self.stream,
                    16_000,
                    self.f32_buf.as_ptr(),
                    self.f32_buf.len() as i32,
                );
            }
            self.decode_new_tokens()
        }

        fn flush_and_reset(&mut self) -> Vec<u16> {
            if self.stream.is_null() {
                self.reset();
                return Vec::new();
            }
            let tail = [0.0f32; TAIL_PAD_SAMPLES];
            unsafe {
                SherpaOnnxOnlineStreamAcceptWaveform(
                    self.stream,
                    16_000,
                    tail.as_ptr(),
                    tail.len() as i32,
                );
                SherpaOnnxOnlineStreamInputFinished(self.stream);
            }
            let final_delta = self.decode_new_tokens();
            self.reset();
            final_delta
        }

        fn reset(&mut self) {
            self.emitted_count = 0;
            // sherpa-onnx v2.0.3: `InputFinished()` permanently marks the stream's feature
            // extractor EOF and `OnlineStreamReset` neither clears `is_eof_` nor drains queued
            // OnlineFbank frames. Destroy and recreate a fresh stream for every utterance.
            unsafe {
                if !self.stream.is_null() {
                    SherpaOnnxDestroyOnlineStream(self.stream);
                }
                self.stream = SherpaOnnxCreateOnlineStream(self.recognizer);
            }
        }
    }

    impl Drop for SherpaPhonemeFrontend {
        fn drop(&mut self) {
            unsafe {
                if !self.stream.is_null() {
                    SherpaOnnxDestroyOnlineStream(self.stream);
                }
                if !self.recognizer.is_null() {
                    SherpaOnnxDestroyOnlineRecognizer(self.recognizer);
                }
            }
        }
    }

    pub fn create_default_phoneme_frontend(
        cache_dir: &Path,
    ) -> Result<Box<dyn PhonemeFrontend>, String> {
        Ok(Box::new(SherpaPhonemeFrontend::from_cache_dir(cache_dir)?))
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod mobile {
    use super::PhonemeFrontend;
    use std::path::Path;

    pub fn create_default_phoneme_frontend(
        _cache_dir: &Path,
    ) -> Result<Box<dyn PhonemeFrontend>, String> {
        Err("fastpath.frontend:ERR_UNSUPPORTED_PLATFORM:Bundled 3M Zipformer frontend requires iOS or Android".to_owned())
    }
}

pub use mobile::create_default_phoneme_frontend;
