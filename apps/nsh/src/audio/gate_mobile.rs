//! Mobile ONNX Runtime backends (`SileroVad` + `OrtSmartTurn`) with persistent buffers and reusable tensors.

#[cfg(any(target_os = "ios", target_os = "android"))]
mod imp {
    use super::super::{
        AsyncTurnProbe, GateConfig, NativeTrial, NeuralGate, TurnBackend, VAD_FRAME_SAMPLES,
        VadBackend,
    };
    use crate::audio::mel::{
        MEL_WINDOW_SAMPLES, N_FRAMES, N_MELS, WhisperMel,
        ort_mobile::{
            ort, release_session, release_value, run_session, session_from_bytes,
            session_from_bytes_with_threads, tensor,
        },
    };
    use std::{ffi::c_void, path::Path, ptr};

    const SILERO_CTX: usize = 64;
    const SILERO_STATE: usize = 256;

    pub struct SileroVad {
        session: *mut c_void,
        in_input_val: *mut c_void,
        in_state_val: *mut c_void,
        in_sr_val: *mut c_void,
        out_prob_val: *mut c_void,
        out_state_val: *mut c_void,
        context: [f32; SILERO_CTX],
        input_buf: Box<[f32]>,
        state_buf: Box<[f32]>,
        sr_buf: Box<[i64]>,
        out_prob_buf: Box<[f32]>,
        out_state_buf: Box<[f32]>,
    }

    unsafe impl Send for SileroVad {}

    impl SileroVad {
        fn new() -> Result<Box<Self>, String> {
            let session = session_from_bytes(include_bytes!(env!("LOOI_SILERO_VAD_PATH")))?;
            let ctx = ort()?;
            let mut vad = Box::new(Self {
                session,
                in_input_val: ptr::null_mut(),
                in_state_val: ptr::null_mut(),
                in_sr_val: ptr::null_mut(),
                out_prob_val: ptr::null_mut(),
                out_state_val: ptr::null_mut(),
                context: [0.0; SILERO_CTX],
                input_buf: vec![0.0f32; SILERO_CTX + VAD_FRAME_SAMPLES].into_boxed_slice(),
                state_buf: vec![0.0f32; SILERO_STATE].into_boxed_slice(),
                sr_buf: vec![16_000i64].into_boxed_slice(),
                out_prob_buf: vec![0.0f32; 1].into_boxed_slice(),
                out_state_buf: vec![0.0f32; SILERO_STATE].into_boxed_slice(),
            });
            unsafe {
                vad.in_input_val = tensor(ctx, &mut vad.input_buf, &[1, 576], 1)?;
                vad.in_state_val = tensor(ctx, &mut vad.state_buf, &[2, 1, 128], 1)?;
                vad.in_sr_val = tensor(ctx, &mut vad.sr_buf, &[], 7)?;
                vad.out_prob_val = tensor(ctx, &mut vad.out_prob_buf, &[1, 1], 1)?;
                vad.out_state_val = tensor(ctx, &mut vad.out_state_buf, &[2, 1, 128], 1)?;
            }
            Ok(vad)
        }
    }

    impl Drop for SileroVad {
        fn drop(&mut self) {
            if let Ok(ctx) = ort() {
                unsafe {
                    for val in [
                        self.in_input_val,
                        self.in_state_val,
                        self.in_sr_val,
                        self.out_prob_val,
                        self.out_state_val,
                    ] {
                        release_value(ctx, val);
                    }
                    release_session(ctx, self.session);
                }
            }
        }
    }

    impl VadBackend for SileroVad {
        fn reset(&mut self) {
            self.context.fill(0.0);
            self.state_buf.fill(0.0);
        }

        fn speech_prob(&mut self, frame_512: &[f32]) -> Result<f32, String> {
            let ctx = ort()?;
            self.input_buf[..SILERO_CTX].copy_from_slice(&self.context);
            self.input_buf[SILERO_CTX..].copy_from_slice(frame_512);
            self.context
                .copy_from_slice(&frame_512[VAD_FRAME_SAMPLES - SILERO_CTX..]);
            let ins = [self.in_input_val, self.in_state_val, self.in_sr_val];
            let mut outs = [self.out_prob_val, self.out_state_val];
            let in_n = [c"input".as_ptr(), c"state".as_ptr(), c"sr".as_ptr()];
            let out_n = [c"output".as_ptr(), c"stateN".as_ptr()];
            unsafe {
                run_session(ctx, self.session, &in_n, &ins, &out_n, &mut outs)?;
            }
            self.state_buf.copy_from_slice(&self.out_state_buf);
            Ok(self.out_prob_buf[0])
        }
    }

    pub struct OrtSmartTurn {
        session: *mut c_void,
        in_feat_val: *mut c_void,
        out_logits_val: *mut c_void,
        mel: WhisperMel,
        padded_buf: Box<[f32]>,
        mel_buf: Box<[f32]>,
        out_logits_buf: Box<[f32]>,
    }

    unsafe impl Send for OrtSmartTurn {}

    impl OrtSmartTurn {
        fn new() -> Result<Box<Self>, String> {
            let cores = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4);
            let turn_threads = (cores / 2).clamp(2, 4) as i32;
            let session = session_from_bytes_with_threads(
                include_bytes!(env!("LOOI_SMART_TURN_PATH")),
                turn_threads,
            )?;
            let ctx = ort()?;
            let mut turn = Box::new(Self {
                session,
                in_feat_val: ptr::null_mut(),
                out_logits_val: ptr::null_mut(),
                mel: WhisperMel::new(),
                padded_buf: vec![0.0f32; MEL_WINDOW_SAMPLES].into_boxed_slice(),
                mel_buf: vec![0.0f32; N_MELS * N_FRAMES].into_boxed_slice(),
                out_logits_buf: vec![0.0f32; 1].into_boxed_slice(),
            });
            unsafe {
                turn.in_feat_val = tensor(ctx, &mut turn.mel_buf, &[1, 80, 800], 1)?;
                turn.out_logits_val = tensor(ctx, &mut turn.out_logits_buf, &[1, 1], 1)?;
            }
            Ok(turn)
        }
    }

    impl Drop for OrtSmartTurn {
        fn drop(&mut self) {
            if let Ok(ctx) = ort() {
                unsafe {
                    release_value(ctx, self.in_feat_val);
                    release_value(ctx, self.out_logits_val);
                    release_session(ctx, self.session);
                }
            }
        }
    }

    impl TurnBackend for OrtSmartTurn {
        fn is_complete(&mut self, samples_16k: &[f32]) -> Result<bool, String> {
            let ctx = ort()?;
            self.mel
                .compute_into(samples_16k, &mut self.padded_buf, &mut self.mel_buf);
            let ins = [self.in_feat_val];
            let mut outs = [self.out_logits_val];
            let in_n = [c"input_features".as_ptr()];
            let out_n = [c"logits".as_ptr()];
            unsafe {
                run_session(ctx, self.session, &in_n, &ins, &out_n, &mut outs)?;
            }
            Ok(self.out_logits_buf[0] >= 0.5)
        }
    }

    pub fn create_silero_vad(trial_dir: Option<&Path>) -> Result<Box<dyn VadBackend>, String> {
        let trial = NativeTrial::new(trial_dir);
        trial
            .run(|| {
                let mut vad = SileroVad::new().map_err(|e| ("fastpath.vad_init".into(), e))?;
                trial.mark_infer();
                vad.speech_prob(&[0.0; VAD_FRAME_SAMPLES])
                    .map_err(|e| ("fastpath.vad_infer".into(), e))?;
                vad.reset();
                Ok(vad as Box<dyn VadBackend>)
            })
            .map_err(|(stage, reason)| format!("{stage}:ERR_VAD_INIT:{reason}"))
    }

    pub fn build_gate(
        config: GateConfig,
        trial_dir: Option<&Path>,
    ) -> (NeuralGate, Option<(String, String)>) {
        let trial = NativeTrial::new(trial_dir);
        let res = trial.run(|| {
            let mut vad = SileroVad::new().map_err(|e| ("gate.init".into(), e))?;
            let mut turn = OrtSmartTurn::new().map_err(|e| ("gate.init".into(), e))?;
            trial.mark_infer();
            vad.speech_prob(&[0.0; VAD_FRAME_SAMPLES])
                .map_err(|e| ("gate.infer".into(), e))?;
            turn.is_complete(&[0.0; 1600])
                .map_err(|e| ("gate.infer".into(), e))?;
            vad.reset();
            Ok((vad, turn))
        });
        match res {
            Ok((vad, turn)) => (
                NeuralGate::with_probe(
                    config,
                    Some(vad),
                    Some(Box::new(AsyncTurnProbe::new(turn))),
                ),
                None,
            ),
            Err((s, r)) => (NeuralGate::new(config, None, None), Some((s, r))),
        }
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod imp {
    use super::super::{GateConfig, NativeTrial, NeuralGate, TurnBackend, VadBackend};
    use std::path::Path;

    type GateBackends = (Box<dyn VadBackend>, Box<dyn TurnBackend>);

    pub fn create_silero_vad(_trial_dir: Option<&Path>) -> Result<Box<dyn VadBackend>, String> {
        Err("Neural VAD requires iOS or Android".into())
    }

    pub fn build_gate(
        config: GateConfig,
        trial_dir: Option<&Path>,
    ) -> (NeuralGate, Option<(String, String)>) {
        let trial = NativeTrial::new(trial_dir);
        let res: Result<GateBackends, (String, String)> = trial.run(|| {
            Err((
                "gate.init".into(),
                "Neural VAD requires iOS or Android".into(),
            ))
        });
        match res {
            Ok((v, t)) => (NeuralGate::new(config, Some(v), Some(t)), None),
            Err((s, r)) => (NeuralGate::new(config, None, None), Some((s, r))),
        }
    }
}

pub use imp::*;
