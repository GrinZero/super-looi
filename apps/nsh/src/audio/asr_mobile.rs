//! Mobile Sherpa-ONNX FFI backends (`SenseVoice` / Whisper offline + `Zipformer` streaming).

#[cfg(any(target_os = "ios", target_os = "android"))]
mod imp {
    use super::super::{
        OfflineAsrModelFiles, SenseVoiceBackend, StreamingBackend, StreamingPartial, asr_error,
        resolve_offline_asr_files,
    };
    use crate::audio::fastpath::frontend::SherpaOnlineResult;
    use std::{
        ffi::{CStr, CString, c_char, c_void},
        path::Path,
    };

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct FeatureConfig {
        sample_rate: i32,
        feature_dim: i32,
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
    struct Whisper {
        encoder: *const c_char,
        decoder: *const c_char,
        language: *const c_char,
        task: *const c_char,
        tail: i32,
        tok_ts: i32,
        seg_ts: i32,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SenseVoice {
        model: *const c_char,
        language: *const c_char,
        use_itn: i32,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Moonshine {
        pre: *const c_char,
        enc: *const c_char,
        uncached: *const c_char,
        cached: *const c_char,
        merged: *const c_char,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Canary {
        enc: *const c_char,
        dec: *const c_char,
        src: *const c_char,
        tgt: *const c_char,
        pnc: i32,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct FunasrNano {
        ea: *const c_char,
        llm: *const c_char,
        emb: *const c_char,
        tok: *const c_char,
        sp: *const c_char,
        up: *const c_char,
        mnt: i32,
        temp: f32,
        tp: f32,
        seed: i32,
        lang: *const c_char,
        itn: i32,
        hw: *const c_char,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Qwen3Asr {
        cf: *const c_char,
        enc: *const c_char,
        dec: *const c_char,
        tok: *const c_char,
        mtl: i32,
        mnt: i32,
        temp: f32,
        tp: f32,
        seed: i32,
        hw: *const c_char,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Cohere {
        enc: *const c_char,
        dec: *const c_char,
        lang: *const c_char,
        punct: i32,
        itn: i32,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct OfflineModelConfig {
        transducer: Transducer,
        paraformer: Single,
        nemo_ctc: Single,
        whisper: Whisper,
        tdnn: Single,
        tokens: *const c_char,
        num_threads: i32,
        debug: i32,
        provider: *const c_char,
        model_type: *const c_char,
        modeling_unit: *const c_char,
        bpe_vocab: *const c_char,
        telespeech_ctc: *const c_char,
        sense_voice: SenseVoice,
        moonshine: Moonshine,
        fire_red_asr: Dual,
        dolphin: Single,
        zipformer_ctc: Single,
        canary: Canary,
        wenet_ctc: Single,
        omnilingual: Single,
        medasr: Single,
        funasr_nano: FunasrNano,
        fire_red_asr_ctc: Single,
        qwen3_asr: Qwen3Asr,
        cohere_transcribe: Cohere,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct OfflineLm {
        model: *const c_char,
        scale: f32,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CtcFst {
        graph: *const c_char,
        max_active: i32,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct OfflineRecognizerConfig {
        feat_config: FeatureConfig,
        model_config: OfflineModelConfig,
        lm_config: OfflineLm,
        decoding_method: *const c_char,
        max_active_paths: i32,
        hotwords_file: *const c_char,
        hotwords_score: f32,
        rule_fsts: *const c_char,
        rule_fars: *const c_char,
        blank_penalty: f32,
        hr: Hr,
        ctc_fst_decoder_config: CtcFst,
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
    #[repr(C)]
    struct AsrResult {
        text: *const c_char,
    }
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
        fn SherpaOnnxOnlineStreamAcceptWaveform(
            s: *const c_void,
            sr: i32,
            samples: *const f32,
            n: i32,
        );
        fn SherpaOnnxIsOnlineStreamReady(r: *const c_void, s: *const c_void) -> i32;
        fn SherpaOnnxDecodeOnlineStream(r: *const c_void, s: *const c_void);
        fn SherpaOnnxGetOnlineStreamResult(
            r: *const c_void,
            s: *const c_void,
        ) -> *const SherpaOnlineResult;
        fn SherpaOnnxDestroyOnlineRecognizerResult(r: *const SherpaOnlineResult);
        fn SherpaOnnxOnlineStreamIsEndpoint(r: *const c_void, s: *const c_void) -> i32;
        fn SherpaOnnxOnlineStreamReset(r: *const c_void, s: *const c_void);
    }
    fn c_path(p: &Path) -> Result<CString, String> {
        if !p.is_file() {
            return Err(asr_error(
                "ERR_MODEL_MISSING",
                format!("Missing file {}", p.display()),
            ));
        }
        CString::new(p.to_string_lossy().as_bytes())
            .map_err(|_| asr_error("ERR_MODEL_PATH", "Invalid model path"))
    }
    pub struct SherpaSenseVoice {
        recognizer: *const c_void,
    }
    unsafe impl Send for SherpaSenseVoice {}
    impl Drop for SherpaSenseVoice {
        fn drop(&mut self) {
            unsafe { SherpaOnnxDestroyOfflineRecognizer(self.recognizer) };
        }
    }
    impl SenseVoiceBackend for SherpaSenseVoice {
        fn decode(&mut self, sr: u32, samples: &[f32]) -> Result<String, String> {
            unsafe {
                let s = SherpaOnnxCreateOfflineStream(self.recognizer);
                if s.is_null() {
                    return Err(asr_error(
                        "ERR_STREAM_CREATE",
                        "SherpaOnnxCreateOfflineStream failed",
                    ));
                }
                SherpaOnnxAcceptWaveformOffline(
                    s,
                    sr as i32,
                    samples.as_ptr(),
                    samples.len() as i32,
                );
                SherpaOnnxDecodeOfflineStream(self.recognizer, s);
                let r = SherpaOnnxGetOfflineStreamResult(s);
                let txt = if !r.is_null() && !(*r).text.is_null() {
                    CStr::from_ptr((*r).text).to_string_lossy().into_owned()
                } else {
                    String::new()
                };
                if !r.is_null() {
                    SherpaOnnxDestroyOfflineRecognizerResult(r);
                }
                SherpaOnnxDestroyOfflineStream(s);
                Ok(txt)
            }
        }
    }
    fn optimal_asr_threads() -> i32 {
        let cores = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        (cores / 2).clamp(2, 4) as i32
    }

    pub fn load_sensevoice(dir: &Path) -> Result<Box<dyn SenseVoiceBackend>, String> {
        let mut cfg: OfflineRecognizerConfig = unsafe { std::mem::zeroed() };
        cfg.feat_config = FeatureConfig {
            sample_rate: 16000,
            feature_dim: 80,
        };
        cfg.model_config.num_threads = optimal_asr_threads();
        cfg.model_config.provider = c"cpu".as_ptr();
        cfg.decoding_method = c"greedy_search".as_ptr();

        let (label, recognizer) = match resolve_offline_asr_files(dir)? {
            OfflineAsrModelFiles::SenseVoice { model, tokens } => {
                let (model_c, tokens_c) = (c_path(&model)?, c_path(&tokens)?);
                cfg.model_config.sense_voice = SenseVoice {
                    model: model_c.as_ptr(),
                    language: c"auto".as_ptr(),
                    use_itn: 1,
                };
                cfg.model_config.tokens = tokens_c.as_ptr();
                ("SenseVoiceSmall INT8", unsafe {
                    SherpaOnnxCreateOfflineRecognizer(&cfg)
                })
            }
            OfflineAsrModelFiles::Whisper {
                encoder,
                decoder,
                tokens,
            } => {
                let (enc_c, dec_c, tok_c) =
                    (c_path(&encoder)?, c_path(&decoder)?, c_path(&tokens)?);
                cfg.model_config.whisper = Whisper {
                    encoder: enc_c.as_ptr(),
                    decoder: dec_c.as_ptr(),
                    language: c"".as_ptr(),
                    task: c"transcribe".as_ptr(),
                    tail: -1,
                    tok_ts: 0,
                    seg_ts: 0,
                };
                cfg.model_config.tokens = tok_c.as_ptr();
                ("Whisper INT8", unsafe {
                    SherpaOnnxCreateOfflineRecognizer(&cfg)
                })
            }
        };
        if recognizer.is_null() {
            return Err(asr_error(
                "ERR_INIT_FAILED",
                format!("Failed to load {label}"),
            ));
        }
        Ok(Box::new(SherpaSenseVoice { recognizer }))
    }
    pub struct SherpaZipformer {
        recognizer: *const c_void,
        stream: *const c_void,
        last_text: String,
    }
    unsafe impl Send for SherpaZipformer {}
    impl Drop for SherpaZipformer {
        fn drop(&mut self) {
            unsafe {
                SherpaOnnxDestroyOnlineStream(self.stream);
                SherpaOnnxDestroyOnlineRecognizer(self.recognizer);
            }
        }
    }
    impl StreamingBackend for SherpaZipformer {
        fn reset(&mut self) {
            self.last_text.clear();
            unsafe { SherpaOnnxOnlineStreamReset(self.recognizer, self.stream) };
        }
        fn accept_and_decode(
            &mut self,
            samples: &[f32],
        ) -> Result<Option<StreamingPartial>, String> {
            unsafe {
                SherpaOnnxOnlineStreamAcceptWaveform(
                    self.stream,
                    16000,
                    samples.as_ptr(),
                    samples.len() as i32,
                );
                let mut decoded_any = false;
                while SherpaOnnxIsOnlineStreamReady(self.recognizer, self.stream) != 0 {
                    SherpaOnnxDecodeOnlineStream(self.recognizer, self.stream);
                    decoded_any = true;
                }
                if !decoded_any {
                    return Ok(None);
                }
                let r = SherpaOnnxGetOnlineStreamResult(self.recognizer, self.stream);
                let txt = if !r.is_null() && !(*r).text.is_null() {
                    CStr::from_ptr((*r).text)
                        .to_string_lossy()
                        .trim()
                        .to_string()
                } else {
                    String::new()
                };
                if !r.is_null() {
                    SherpaOnnxDestroyOnlineRecognizerResult(r);
                }
                let ep = SherpaOnnxOnlineStreamIsEndpoint(self.recognizer, self.stream) != 0;
                if ep {
                    self.last_text.clear();
                    SherpaOnnxOnlineStreamReset(self.recognizer, self.stream);
                    return Ok(if txt.is_empty() {
                        None
                    } else {
                        Some(StreamingPartial {
                            text: txt,
                            is_endpoint: true,
                        })
                    });
                }
                if txt != self.last_text && !txt.is_empty() {
                    self.last_text = txt.clone();
                    return Ok(Some(StreamingPartial {
                        text: txt,
                        is_endpoint: false,
                    }));
                }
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
        cfg.feat_config = FeatureConfig {
            sample_rate: 16000,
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
        cfg.enable_endpoint = 1;
        cfg.r1 = 2.4;
        cfg.r2 = 0.5;
        cfg.r3 = 20.0;
        let rec = unsafe { SherpaOnnxCreateOnlineRecognizer(&cfg) };
        if rec.is_null() {
            return Err(asr_error(
                "ERR_INIT_FAILED",
                "Failed to load Streaming Zipformer",
            ));
        }
        let stream = unsafe { SherpaOnnxCreateOnlineStream(rec) };
        if stream.is_null() {
            unsafe { SherpaOnnxDestroyOnlineRecognizer(rec) };
            return Err(asr_error(
                "ERR_STREAM_CREATE",
                "Failed to create online ASR stream",
            ));
        }
        Ok(SherpaZipformer {
            recognizer: rec,
            stream,
            last_text: String::new(),
        })
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod imp {
    use super::super::{SenseVoiceBackend, StreamingBackend, StreamingPartial, asr_error};
    use std::path::Path;

    pub struct SherpaZipformer;
    impl StreamingBackend for SherpaZipformer {
        fn accept_and_decode(&mut self, _: &[f32]) -> Result<Option<StreamingPartial>, String> {
            Ok(None)
        }
        fn reset(&mut self) {}
    }
    pub fn load_sensevoice(_: &Path) -> Result<Box<dyn SenseVoiceBackend>, String> {
        Err(asr_error(
            "ERR_UNSUPPORTED_PLATFORM",
            "Local SenseVoice requires iOS or Android",
        ))
    }
    pub fn load_zipformer(_: &Path) -> Result<SherpaZipformer, String> {
        Err(asr_error(
            "ERR_UNSUPPORTED_PLATFORM",
            "Streaming Zipformer requires iOS or Android",
        ))
    }
}

pub use imp::*;
