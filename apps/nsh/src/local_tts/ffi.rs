//! `sherpa-onnx` v2.0.3 offline TTS C-API bindings (iOS and Android) and structured desktop stub.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use super::pack::{ModelFamily, ResolvedPack, TtsError};
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use std::sync::atomic::AtomicU64;

pub(crate) const PLAYBACK_RATE: u32 = 24_000;

#[derive(Clone, Debug)]
pub struct GeneratedPcm {
    pub cancelled: bool,
    pub pcm24k: Vec<u8>,
    pub native_sample_rate: u32,
    pub duration_ms: f64,
    pub synth_ms: f64,
    pub rtf: f64,
}

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
fn encode_sample(sample: f32) -> [u8; 2] {
    let sample = if sample.is_finite() { sample } else { 0.0 };
    let value = (sample.clamp(-1.0, 1.0) * 32768.0)
        .round()
        .clamp(-32768.0, 32767.0) as i16;
    value.to_le_bytes()
}

/// Resample mono `[-1.0, 1.0]` f32 audio into mono PCM16LE bytes at `output_rate` using a
/// Blackman-windowed sinc anti-aliasing filter (prevents 44.1 kHz -> 24 kHz high-frequency aliasing).
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub(crate) fn resample_to_pcm16(samples: &[f32], input_rate: u32, output_rate: u32) -> Vec<u8> {
    if samples.is_empty() {
        return Vec::new();
    }
    let in_rate = input_rate.max(1) as f64;
    let out_rate = output_rate.max(1) as f64;
    if input_rate == output_rate {
        let mut output = Vec::with_capacity(samples.len() * 2);
        for &s in samples {
            output.extend_from_slice(&encode_sample(s));
        }
        return output;
    }
    let step = in_rate / out_rate;
    let out_len = ((samples.len() as f64) / step).ceil() as usize;
    let mut output = Vec::with_capacity(out_len * 2);
    // Low-pass cutoff at 0.92 * Nyquist of the lower sample rate (half-width 8 taps).
    let cutoff = if step > 1.0 { 0.92 / step } else { 0.92 };
    let half_taps: isize = 8;
    let len_isize = samples.len() as isize;
    let pi = std::f64::consts::PI;

    for out_idx in 0..out_len {
        let center = out_idx as f64 * step;
        let center_floor = center.floor() as isize;
        let mut acc = 0.0_f64;
        let mut weight_sum = 0.0_f64;
        for k in (center_floor - half_taps + 1)..=(center_floor + half_taps) {
            if k < 0 || k >= len_isize {
                continue;
            }
            let x = center - k as f64;
            let sinc = if x.abs() < 1e-9 {
                1.0
            } else {
                let pix = pi * cutoff * x;
                pix.sin() / pix
            };
            // Blackman window over [-half_taps, +half_taps]
            let u = (x / half_taps as f64 + 1.0) * 0.5;
            let window = if (0.0..=1.0).contains(&u) {
                0.42 - 0.5 * (2.0 * pi * u).cos() + 0.08 * (4.0 * pi * u).cos()
            } else {
                0.0
            };
            let w = sinc * window;
            let raw = samples[k as usize];
            let s = if raw.is_finite() {
                raw.clamp(-1.0, 1.0) as f64
            } else {
                0.0
            };
            acc += s * w;
            weight_sum += w;
        }
        let sample = if weight_sum > 1e-9 {
            (acc / weight_sum) as f32
        } else {
            0.0
        };
        output.extend_from_slice(&encode_sample(sample));
    }
    output
}

#[cfg(any(target_os = "ios", target_os = "android"))]
mod mobile {
    use super::{
        super::multilingual_g2p::{
            build_ipa_alias_map, collect_known_ipa_words, encode_multilingual_text,
            format_augmented_lexicon_entries, normalize_numbers_by_context,
        },
        super::pack::{ModelFamily, PACK_LOOI_VITS_ZH, ResolvedPack, ResolvedPackFiles, TtsError},
        GeneratedPcm, PLAYBACK_RATE, resample_to_pcm16,
    };
    use serde_json::json;
    use std::{
        collections::{HashMap, HashSet},
        ffi::{CString, c_char, c_void},
        fs, mem,
        path::Path,
        ptr, slice,
        sync::atomic::{AtomicBool, AtomicU64, Ordering},
        time::Instant,
    };

    #[repr(C)]
    struct SherpaOnnxOfflineTtsVitsModelConfig {
        model: *const c_char,
        lexicon: *const c_char,
        tokens: *const c_char,
        data_dir: *const c_char,
        noise_scale: f32,
        noise_scale_w: f32,
        length_scale: f32,
        dict_dir: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineTtsMatchaModelConfig {
        acoustic_model: *const c_char,
        vocoder: *const c_char,
        lexicon: *const c_char,
        tokens: *const c_char,
        data_dir: *const c_char,
        noise_scale: f32,
        length_scale: f32,
        dict_dir: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineTtsKokoroModelConfig {
        model: *const c_char,
        voices: *const c_char,
        tokens: *const c_char,
        data_dir: *const c_char,
        length_scale: f32,
        dict_dir: *const c_char,
        lexicon: *const c_char,
        lang: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineTtsKittenModelConfig {
        model: *const c_char,
        voices: *const c_char,
        tokens: *const c_char,
        data_dir: *const c_char,
        length_scale: f32,
        lexicon: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineTtsZipvoiceModelConfig {
        tokens: *const c_char,
        encoder: *const c_char,
        decoder: *const c_char,
        vocoder: *const c_char,
        data_dir: *const c_char,
        lexicon: *const c_char,
        feat_scale: f32,
        t_shift: f32,
        target_rms: f32,
        guidance_scale: f32,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineTtsPocketModelConfig {
        lm_flow: *const c_char,
        lm_main: *const c_char,
        encoder: *const c_char,
        decoder: *const c_char,
        text_conditioner: *const c_char,
        vocab_json: *const c_char,
        token_scores_json: *const c_char,
        voice_embedding_cache_capacity: i32,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineTtsSupertonicModelConfig {
        duration_predictor: *const c_char,
        text_encoder: *const c_char,
        vector_estimator: *const c_char,
        vocoder: *const c_char,
        tts_json: *const c_char,
        unicode_indexer: *const c_char,
        voice_style: *const c_char,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineTtsModelConfig {
        vits: SherpaOnnxOfflineTtsVitsModelConfig,
        num_threads: i32,
        debug: i32,
        provider: *const c_char,
        matcha: SherpaOnnxOfflineTtsMatchaModelConfig,
        kokoro: SherpaOnnxOfflineTtsKokoroModelConfig,
        kitten: SherpaOnnxOfflineTtsKittenModelConfig,
        zipvoice: SherpaOnnxOfflineTtsZipvoiceModelConfig,
        pocket: SherpaOnnxOfflineTtsPocketModelConfig,
        supertonic: SherpaOnnxOfflineTtsSupertonicModelConfig,
    }

    #[repr(C)]
    struct SherpaOnnxOfflineTtsConfig {
        model: SherpaOnnxOfflineTtsModelConfig,
        rule_fsts: *const c_char,
        max_num_sentences: i32,
        rule_fars: *const c_char,
        silence_scale: f32,
    }

    #[repr(C)]
    struct SherpaOnnxGenerationConfig {
        silence_scale: f32,
        speed: f32,
        sid: i32,
        reference_audio: *const f32,
        reference_audio_len: i32,
        reference_sample_rate: i32,
        reference_text: *const c_char,
        num_steps: i32,
        extra: *const c_char,
        phoneme_codepoints: *const i32,
        phoneme_codepoints_lens: *const i32,
        phoneme_codepoints_num_sentences: i32,
        tokens: *const *const c_char,
        tokens_lens: *const i32,
        tokens_num_sentences: i32,
    }

    #[repr(C)]
    struct SherpaOnnxGeneratedAudio {
        samples: *const f32,
        n: i32,
        sample_rate: i32,
    }

    type ProgressCallback = Option<
        unsafe extern "C" fn(samples: *const f32, n: i32, progress: f32, arg: *mut c_void) -> i32,
    >;

    unsafe extern "C" {
        fn SherpaOnnxCreateOfflineTts(config: *const SherpaOnnxOfflineTtsConfig) -> *const c_void;
        fn SherpaOnnxDestroyOfflineTts(tts: *const c_void);
        fn SherpaOnnxOfflineTtsSampleRate(tts: *const c_void) -> i32;
        fn SherpaOnnxOfflineTtsNumSpeakers(tts: *const c_void) -> i32;
        fn SherpaOnnxOfflineTtsGenerateWithConfig(
            tts: *const c_void,
            text: *const c_char,
            config: *const SherpaOnnxGenerationConfig,
            callback: ProgressCallback,
            arg: *mut c_void,
        ) -> *const SherpaOnnxGeneratedAudio;
        fn SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio: *const SherpaOnnxGeneratedAudio);
    }

    struct CancelContext<'a> {
        active_generation: &'a AtomicU64,
        my_generation: u64,
        cancelled: AtomicBool,
    }

    unsafe extern "C" fn progress_callback(
        _samples: *const f32,
        _n: i32,
        _progress: f32,
        arg: *mut c_void,
    ) -> i32 {
        if arg.is_null() {
            return 1;
        }
        let ctx = unsafe { &*(arg as *const CancelContext<'_>) };
        if ctx.active_generation.load(Ordering::Acquire) != ctx.my_generation {
            ctx.cancelled.store(true, Ordering::Release);
            0
        } else {
            1
        }
    }

    fn path_cstring(path: &Path) -> Result<CString, TtsError> {
        CString::new(path.to_string_lossy().as_bytes()).map_err(|_| {
            TtsError::new(
                "local_tts.engine.load",
                "ERR_LOCAL_TTS_INVALID_PATH",
                format!("Path contains interior NUL byte: {}", path.display()),
            )
        })
    }

    pub struct OfflineTtsEngine {
        tts: *const c_void,
        pub pack_id: String,
        pub family: ModelFamily,
        pub sample_rate: u32,
        pub num_speakers: u32,
        ipa_aliases: HashMap<String, String>,
        known_ipa_words: HashSet<String>,
    }

    unsafe impl Send for OfflineTtsEngine {}

    impl OfflineTtsEngine {
        pub fn load(pack: &ResolvedPack) -> Result<Self, TtsError> {
            let mut kept_strings: Vec<CString> = Vec::new();
            let mut config: SherpaOnnxOfflineTtsConfig = unsafe { mem::zeroed() };
            config.model.num_threads = 4;
            config.model.debug = 0;
            config.model.provider = c"cpu".as_ptr();
            config.max_num_sentences = 1;
            config.silence_scale = 0.2;

            let mut ipa_aliases: HashMap<String, String> = HashMap::new();
            let mut known_ipa_words: HashSet<String> = HashSet::new();
            match &pack.files {
                ResolvedPackFiles::Vits {
                    model,
                    tokens,
                    lexicon,
                    rule_fsts,
                    ..
                } => {
                    let is_student = pack.id == PACK_LOOI_VITS_ZH;
                    let mut effective_lexicon = lexicon.clone();
                    if is_student && let Ok(tokens_raw) = fs::read_to_string(tokens) {
                        let aliases = build_ipa_alias_map(&tokens_raw);
                        if !aliases.is_empty()
                            && let Some(parent) = lexicon.parent()
                            && let Ok(orig_lex) = fs::read_to_string(lexicon)
                        {
                            known_ipa_words = collect_known_ipa_words(&orig_lex);
                            let aug_path = parent.join(".lexicon.ipa.txt");
                            let mut combined = orig_lex;
                            if !combined.ends_with('\n') {
                                combined.push('\n');
                            }
                            combined.push_str(&format_augmented_lexicon_entries(&aliases));
                            if fs::write(&aug_path, combined).is_ok() {
                                effective_lexicon = aug_path;
                                ipa_aliases = aliases;
                            }
                        }
                    }

                    kept_strings.push(path_cstring(model)?);
                    kept_strings.push(path_cstring(tokens)?);
                    kept_strings.push(path_cstring(&effective_lexicon)?);
                    let has_fsts = !rule_fsts.is_empty();
                    if has_fsts {
                        let joined = rule_fsts
                            .iter()
                            .map(|p| p.to_string_lossy().into_owned())
                            .collect::<Vec<_>>()
                            .join(",");
                        let c_fsts = CString::new(joined.as_bytes()).map_err(|_| {
                            TtsError::new(
                                "local_tts.engine.load",
                                "ERR_LOCAL_TTS_INVALID_PATH",
                                "Rule FST path list contains interior NUL byte",
                            )
                        })?;
                        kept_strings.push(c_fsts);
                    }
                    config.model.vits.model = kept_strings[0].as_ptr();
                    config.model.vits.tokens = kept_strings[1].as_ptr();
                    config.model.vits.lexicon = kept_strings[2].as_ptr();
                    config.model.vits.noise_scale = 0.667;
                    config.model.vits.noise_scale_w = if is_student { 0.55 } else { 0.8 };
                    config.model.vits.length_scale = 1.0;
                    if is_student {
                        config.silence_scale = 0.35;
                    }
                    if has_fsts {
                        config.rule_fsts = kept_strings[3].as_ptr();
                    }
                }
                ResolvedPackFiles::Supertonic {
                    duration_predictor,
                    text_encoder,
                    vector_estimator,
                    vocoder,
                    tts_json,
                    unicode_indexer,
                    voice_style,
                } => {
                    for path in [
                        duration_predictor,
                        text_encoder,
                        vector_estimator,
                        vocoder,
                        tts_json,
                        unicode_indexer,
                        voice_style,
                    ] {
                        kept_strings.push(path_cstring(path)?);
                    }
                    config.model.supertonic.duration_predictor = kept_strings[0].as_ptr();
                    config.model.supertonic.text_encoder = kept_strings[1].as_ptr();
                    config.model.supertonic.vector_estimator = kept_strings[2].as_ptr();
                    config.model.supertonic.vocoder = kept_strings[3].as_ptr();
                    config.model.supertonic.tts_json = kept_strings[4].as_ptr();
                    config.model.supertonic.unicode_indexer = kept_strings[5].as_ptr();
                    config.model.supertonic.voice_style = kept_strings[6].as_ptr();
                }
            }

            let tts = unsafe { SherpaOnnxCreateOfflineTts(&config) };
            drop(kept_strings);
            if tts.is_null() {
                return Err(TtsError::new(
                    "local_tts.engine.load",
                    "ERR_LOCAL_TTS_ENGINE_INIT",
                    format!(
                        "SherpaOnnxCreateOfflineTts returned null for pack '{}'",
                        pack.id
                    ),
                ));
            }
            let sample_rate = unsafe { SherpaOnnxOfflineTtsSampleRate(tts) }.max(1) as u32;
            let num_speakers = unsafe { SherpaOnnxOfflineTtsNumSpeakers(tts) }.max(1) as u32;
            Ok(Self {
                tts,
                pack_id: pack.id.clone(),
                family: pack.family,
                sample_rate,
                num_speakers,
                ipa_aliases,
                known_ipa_words,
            })
        }

        #[allow(clippy::too_many_arguments)]
        pub fn generate(
            &self,
            text: &str,
            sid: i32,
            speed: f32,
            lang: Option<&str>,
            num_steps: i32,
            silence_scale: f32,
            active_generation: &AtomicU64,
            my_generation: u64,
        ) -> Result<GeneratedPcm, TtsError> {
            if active_generation.load(Ordering::Acquire) != my_generation {
                return Ok(GeneratedPcm {
                    cancelled: true,
                    pcm24k: Vec::new(),
                    native_sample_rate: self.sample_rate,
                    duration_ms: 0.0,
                    synth_ms: 0.0,
                    rtf: 0.0,
                });
            }
            let encoded_text = if self.pack_id == PACK_LOOI_VITS_ZH {
                let effective_lang = lang
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .unwrap_or_else(|| {
                        if text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)) {
                            "zh"
                        } else {
                            "en"
                        }
                    });
                let normalized = normalize_numbers_by_context(text, effective_lang);
                if !self.ipa_aliases.is_empty() {
                    encode_multilingual_text(
                        &normalized,
                        effective_lang,
                        &self.ipa_aliases,
                        &self.known_ipa_words,
                    )
                    .or(Some(normalized))
                } else {
                    Some(normalized)
                }
            } else {
                None
            };
            let effective_text = encoded_text.as_deref().unwrap_or(text);
            let c_text = CString::new(effective_text.as_bytes()).map_err(|_| {
                TtsError::new(
                    "local_tts.engine.synthesize",
                    "ERR_LOCAL_TTS_INVALID_TEXT",
                    "Input text contains interior NUL byte",
                )
            })?;
            let extra_json = if self.family == ModelFamily::Supertonic {
                lang.map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(|code| json!({ "lang": code }).to_string())
            } else {
                None
            };
            let c_extra = match extra_json {
                Some(raw) => Some(CString::new(raw.as_bytes()).map_err(|_| {
                    TtsError::new(
                        "local_tts.engine.synthesize",
                        "ERR_LOCAL_TTS_INVALID_LANG",
                        "Language parameter contains interior NUL byte",
                    )
                })?),
                None => None,
            };

            let default_silence = if self.pack_id == PACK_LOOI_VITS_ZH {
                0.35
            } else {
                0.2
            };
            let safe_silence = if silence_scale.is_finite() && silence_scale > 0.0 {
                if self.pack_id == PACK_LOOI_VITS_ZH && (silence_scale - 0.2).abs() < 1e-4 {
                    default_silence
                } else {
                    silence_scale.clamp(0.0, 2.0)
                }
            } else {
                default_silence
            };
            let base_speed = if speed.is_finite() {
                speed.clamp(0.5, 2.0)
            } else {
                1.0
            };
            let is_latin_ipa = self.pack_id == PACK_LOOI_VITS_ZH
                && lang.is_some_and(|l| {
                    matches!(l.trim().to_ascii_lowercase().as_str(), "de" | "fr" | "it")
                });
            let safe_speed = if is_latin_ipa {
                (base_speed * 0.94).clamp(0.5, 2.0)
            } else {
                base_speed
            };

            let mut gen_cfg: SherpaOnnxGenerationConfig = unsafe { mem::zeroed() };
            gen_cfg.silence_scale = safe_silence;
            gen_cfg.speed = safe_speed;
            gen_cfg.sid = sid.max(0);
            gen_cfg.num_steps = if self.family == ModelFamily::Supertonic {
                if num_steps > 0 {
                    num_steps.clamp(1, 32)
                } else {
                    5
                }
            } else {
                0
            };
            gen_cfg.extra = c_extra.as_ref().map_or(ptr::null(), |s| s.as_ptr());

            let ctx = CancelContext {
                active_generation,
                my_generation,
                cancelled: AtomicBool::new(false),
            };
            let started = Instant::now();
            let audio = unsafe {
                SherpaOnnxOfflineTtsGenerateWithConfig(
                    self.tts,
                    c_text.as_ptr(),
                    &gen_cfg,
                    Some(progress_callback),
                    (&ctx as *const CancelContext<'_>) as *mut c_void,
                )
            };
            let synth_ms = started.elapsed().as_secs_f64() * 1000.0;

            let was_cancelled = ctx.cancelled.load(Ordering::Acquire)
                || active_generation.load(Ordering::Acquire) != my_generation;
            if was_cancelled {
                if !audio.is_null() {
                    unsafe { SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio) };
                }
                return Ok(GeneratedPcm {
                    cancelled: true,
                    pcm24k: Vec::new(),
                    native_sample_rate: self.sample_rate,
                    duration_ms: 0.0,
                    synth_ms,
                    rtf: 0.0,
                });
            }
            if audio.is_null() {
                return Err(TtsError::new(
                    "local_tts.engine.synthesize",
                    "ERR_LOCAL_TTS_SYNTH_FAILED",
                    format!(
                        "SherpaOnnxOfflineTtsGenerateWithConfig returned null for pack '{}'",
                        self.pack_id
                    ),
                ));
            }
            let (native_rate, pcm24k) = unsafe {
                let raw = &*audio;
                let rate = if raw.sample_rate > 0 {
                    raw.sample_rate as u32
                } else {
                    self.sample_rate
                };
                let samples = if raw.samples.is_null() || raw.n <= 0 {
                    &[][..]
                } else {
                    slice::from_raw_parts(raw.samples, raw.n as usize)
                };
                let pcm = resample_to_pcm16(samples, rate, PLAYBACK_RATE);
                SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio);
                (rate, pcm)
            };
            let duration_ms = (pcm24k.len() / 2) as f64 * 1000.0 / PLAYBACK_RATE as f64;
            let rtf = if duration_ms > 0.0 {
                synth_ms / duration_ms
            } else {
                0.0
            };
            eprintln!(
                "[local-tts] synth pack={} lang={} dur={:.0}ms synth={:.0}ms rtf={:.2}",
                self.pack_id,
                lang.unwrap_or("-"),
                duration_ms,
                synth_ms,
                rtf,
            );
            Ok(GeneratedPcm {
                cancelled: false,
                pcm24k,
                native_sample_rate: native_rate,
                duration_ms,
                synth_ms,
                rtf,
            })
        }
    }

    impl Drop for OfflineTtsEngine {
        fn drop(&mut self) {
            if !self.tts.is_null() {
                unsafe { SherpaOnnxDestroyOfflineTts(self.tts) };
            }
        }
    }
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub use mobile::OfflineTtsEngine;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub struct OfflineTtsEngine {
    pub pack_id: String,
    pub family: ModelFamily,
    pub sample_rate: u32,
    pub num_speakers: u32,
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
impl OfflineTtsEngine {
    pub fn load(_pack: &ResolvedPack) -> Result<Self, TtsError> {
        Err(TtsError::new(
            "local_tts.host",
            "ERR_LOCAL_TTS_UNSUPPORTED_HOST",
            "Local TTS engine is available on iOS and Android",
        ))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn generate(
        &self,
        _text: &str,
        _sid: i32,
        _speed: f32,
        _lang: Option<&str>,
        _num_steps: i32,
        _silence_scale: f32,
        _active_generation: &AtomicU64,
        _my_generation: u64,
    ) -> Result<GeneratedPcm, TtsError> {
        Err(TtsError::new(
            "local_tts.host",
            "ERR_LOCAL_TTS_UNSUPPORTED_HOST",
            "Local TTS engine is available on iOS and Android",
        ))
    }
}
