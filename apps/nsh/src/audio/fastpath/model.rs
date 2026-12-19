//! Pure-Rust `.slfp` v2 streaming phoneme-sequence Fast-Brain engine.
//!
//! Architecture (matches `tools/fastpath-train/model_v2.py` bit-for-bit):
//! - Input: 263-token tone-marked Mandarin + English ARPAbet phoneme IDs emitted by
//!   the bundled pretrained 3M Zipformer acoustic foundation (`sherpa-onnx-kws-zipformer-zh-en-3M`).
//! - Token Embedding (`263 -> 96`) + LayerNorm
//! - 3× Causal Dilated Depthwise-Separable Conv1d (`d_model=96`, `k=3`, `dilation=[1, 2, 4]`)
//! - 2× Causal UniGRU (`hidden=96`)
//! - 3 Heads: `action[10]`, `bio[7] + early_exit[1]`, `reject[1] + guard_cat[10]`
//! - Size: ~178 KB INT8 symmetric per-row with IEEE CRC32 integrity verification (Fail-Closed).

use std::collections::VecDeque;

use super::vocab::{UNK_ID, VOCAB_SIZE};

pub const SLFP_MAGIC: [u8; 4] = *b"SLFP";
pub const SLFP_VERSION: u16 = 2;
pub const SLFP_HEADER_SIZE: usize = 32;

pub const D_MODEL: usize = 96;
pub const NUM_DS_BLOCKS: usize = 3;
pub const DS_DILATIONS: [usize; NUM_DS_BLOCKS] = [1, 2, 4];
pub const NUM_GRU_LAYERS: usize = 2;
pub const NUM_ACTIONS: usize = 10;
pub const NUM_BIO_TAGS: usize = 7;
pub const NUM_BIO_EXIT_LOGITS: usize = NUM_BIO_TAGS + 1;
pub const NUM_GUARD_CATS: usize = 10;
pub const NUM_GUARD_LOGITS: usize = 1 + NUM_GUARD_CATS;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum ActionKind {
    TurnOn = 0,
    TurnOff = 1,
    SetRange = 2,
    StepUp = 3,
    StepDown = 4,
    SetChoice = 5,
    TriggerAction = 6,
    RoomBatch = 7,
    Estop = 8,
    NonControlEscalate = 9,
}

impl ActionKind {
    pub fn from_index(idx: usize) -> Self {
        match idx {
            0 => Self::TurnOn,
            1 => Self::TurnOff,
            2 => Self::SetRange,
            3 => Self::StepUp,
            4 => Self::StepDown,
            5 => Self::SetChoice,
            6 => Self::TriggerAction,
            7 => Self::RoomBatch,
            8 => Self::Estop,
            _ => Self::NonControlEscalate,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::TurnOn => "turn_on",
            Self::TurnOff => "turn_off",
            Self::SetRange => "set_range",
            Self::StepUp => "step_up",
            Self::StepDown => "step_down",
            Self::SetChoice => "set_choice",
            Self::TriggerAction => "trigger_action",
            Self::RoomBatch => "room_batch",
            Self::Estop => "estop",
            Self::NonControlEscalate => "non_control_escalate",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u16)]
pub enum QuantMode {
    F32 = 0,
    Int8 = 1,
}

impl QuantMode {
    pub fn from_u16(v: u16) -> Result<Self, String> {
        match v {
            0 => Ok(Self::F32),
            1 => Ok(Self::Int8),
            _ => Err(format!(
                "fastpath.slfp:ERR_UNSUPPORTED_QUANT:Unsupported quant_mode {v}"
            )),
        }
    }
}

/// Matrix stored either in raw `f32` or symmetric per-row `i8` (`row * scale[r]`).
#[derive(Clone, Debug)]
pub enum QuantMatrix {
    F32 {
        rows: usize,
        cols: usize,
        data: Vec<f32>,
    },
    Int8 {
        rows: usize,
        cols: usize,
        scales: Vec<f32>,
        data: Vec<i8>,
    },
}

impl QuantMatrix {
    pub fn zeros(rows: usize, cols: usize, mode: QuantMode) -> Self {
        match mode {
            QuantMode::F32 => Self::F32 {
                rows,
                cols,
                data: vec![0.0; rows * cols],
            },
            QuantMode::Int8 => Self::Int8 {
                rows,
                cols,
                scales: vec![1.0; rows],
                data: vec![0i8; rows * cols],
            },
        }
    }

    pub fn from_f32(
        rows: usize,
        cols: usize,
        values: Vec<f32>,
        mode: QuantMode,
    ) -> Result<Self, String> {
        let expected = rows.checked_mul(cols).ok_or_else(|| {
            "fastpath.slfp:ERR_DIM_OVERFLOW:Matrix dimensions overflow".to_owned()
        })?;
        if values.len() != expected {
            return Err(format!(
                "fastpath.slfp:ERR_TENSOR_LEN:Expected {expected} elements for [{rows}, {cols}], got {}",
                values.len()
            ));
        }
        if !values.iter().all(|v| v.is_finite()) {
            return Err("fastpath.slfp:ERR_NON_FINITE:Matrix contains NaN or Inf".to_owned());
        }
        match mode {
            QuantMode::F32 => Ok(Self::F32 {
                rows,
                cols,
                data: values,
            }),
            QuantMode::Int8 => {
                let mut scales = Vec::with_capacity(rows);
                let mut qdata = Vec::with_capacity(expected);
                for r in 0..rows {
                    let row = &values[r * cols..(r + 1) * cols];
                    let max_abs = row.iter().fold(0.0f32, |acc, &x| acc.max(x.abs()));
                    let scale = if max_abs > 1e-12 {
                        max_abs / 127.0
                    } else {
                        1.0
                    };
                    let inv = 1.0 / scale;
                    scales.push(scale);
                    for &x in row {
                        qdata.push((x * inv).round().clamp(-127.0, 127.0) as i8);
                    }
                }
                Ok(Self::Int8 {
                    rows,
                    cols,
                    scales,
                    data: qdata,
                })
            }
        }
    }

    #[inline]
    pub fn row_into(&self, row: usize, dst: &mut [f32]) {
        match self {
            Self::F32 { cols, data, .. } => {
                let start = row * *cols;
                dst[..*cols].copy_from_slice(&data[start..start + *cols]);
            }
            Self::Int8 {
                cols, scales, data, ..
            } => {
                let s = scales[row];
                let start = row * *cols;
                for (d, &q) in dst[..*cols].iter_mut().zip(&data[start..start + *cols]) {
                    *d = f32::from(q) * s;
                }
            }
        }
    }

    #[inline]
    pub fn matvec_bias(&self, x: &[f32], bias: &[f32], out: &mut [f32]) {
        match self {
            Self::F32 { rows, cols, data } => {
                debug_assert_eq!(x.len(), *cols);
                debug_assert_eq!(bias.len(), *rows);
                debug_assert_eq!(out.len(), *rows);
                for r in 0..*rows {
                    let row = &data[r * *cols..(r + 1) * *cols];
                    out[r] = bias[r] + dot_f32(row, x);
                }
            }
            Self::Int8 {
                rows,
                cols,
                scales,
                data,
            } => {
                debug_assert_eq!(x.len(), *cols);
                debug_assert_eq!(bias.len(), *rows);
                debug_assert_eq!(out.len(), *rows);
                for r in 0..*rows {
                    let row = &data[r * *cols..(r + 1) * *cols];
                    out[r] = bias[r] + scales[r] * dot_i8_f32(row, x);
                }
            }
        }
    }

    fn write_to(&self, out: &mut Vec<u8>) {
        match self {
            Self::F32 { data, .. } => {
                for &v in data {
                    out.extend_from_slice(&v.to_le_bytes());
                }
            }
            Self::Int8 { scales, data, .. } => {
                for &s in scales {
                    out.extend_from_slice(&s.to_le_bytes());
                }
                for &q in data {
                    out.push(q as u8);
                }
            }
        }
    }

    fn read_from(
        bytes: &[u8],
        cursor: &mut usize,
        rows: usize,
        cols: usize,
        mode: QuantMode,
    ) -> Result<Self, String> {
        let count = rows.checked_mul(cols).ok_or_else(|| {
            "fastpath.slfp:ERR_DIM_OVERFLOW:Matrix dimensions overflow".to_owned()
        })?;
        match mode {
            QuantMode::F32 => {
                let data = read_f32_vec(bytes, cursor, count)?;
                Ok(Self::F32 { rows, cols, data })
            }
            QuantMode::Int8 => {
                let scales = read_f32_vec(bytes, cursor, rows)?;
                let end = cursor
                    .checked_add(count)
                    .filter(|&e| e <= bytes.len())
                    .ok_or_else(|| {
                        "fastpath.slfp:ERR_TRUNCATED:Unexpected EOF in i8 weights".to_owned()
                    })?;
                let data: Vec<i8> = bytes[*cursor..end].iter().map(|&b| b as i8).collect();
                *cursor = end;
                Ok(Self::Int8 {
                    rows,
                    cols,
                    scales,
                    data,
                })
            }
        }
    }
}

#[inline]
pub fn dot_f32_scalar(a: &[f32], b: &[f32]) -> f32 {
    let mut s0 = 0.0f32;
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    let mut s3 = 0.0f32;
    let n = a.len().min(b.len());
    let mut i = 0usize;
    while i + 4 <= n {
        s0 += a[i] * b[i];
        s1 += a[i + 1] * b[i + 1];
        s2 += a[i + 2] * b[i + 2];
        s3 += a[i + 3] * b[i + 3];
        i += 4;
    }
    let mut sum = (s0 + s1) + (s2 + s3);
    while i < n {
        sum += a[i] * b[i];
        i += 1;
    }
    sum
}

#[inline]
pub fn dot_i8_f32_scalar(q: &[i8], x: &[f32]) -> f32 {
    let mut s0 = 0.0f32;
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    let mut s3 = 0.0f32;
    let n = q.len().min(x.len());
    let mut i = 0usize;
    while i + 4 <= n {
        s0 += f32::from(q[i]) * x[i];
        s1 += f32::from(q[i + 1]) * x[i + 1];
        s2 += f32::from(q[i + 2]) * x[i + 2];
        s3 += f32::from(q[i + 3]) * x[i + 3];
        i += 4;
    }
    let mut sum = (s0 + s1) + (s2 + s3);
    while i < n {
        sum += f32::from(q[i]) * x[i];
        i += 1;
    }
    sum
}

#[cfg(target_arch = "aarch64")]
#[inline]
pub fn dot_f32(a: &[f32], b: &[f32]) -> f32 {
    use std::arch::aarch64::{vaddvq_f32, vdupq_n_f32, vfmaq_f32, vld1q_f32};
    let n = a.len().min(b.len());
    let mut i = 0usize;
    unsafe {
        let mut acc0 = vdupq_n_f32(0.0);
        let mut acc1 = vdupq_n_f32(0.0);
        while i + 8 <= n {
            let va0 = vld1q_f32(a.as_ptr().add(i));
            let vb0 = vld1q_f32(b.as_ptr().add(i));
            let va1 = vld1q_f32(a.as_ptr().add(i + 4));
            let vb1 = vld1q_f32(b.as_ptr().add(i + 4));
            acc0 = vfmaq_f32(acc0, va0, vb0);
            acc1 = vfmaq_f32(acc1, va1, vb1);
            i += 8;
        }
        let mut sum = vaddvq_f32(acc0) + vaddvq_f32(acc1);
        while i < n {
            sum += *a.get_unchecked(i) * *b.get_unchecked(i);
            i += 1;
        }
        sum
    }
}

#[cfg(not(target_arch = "aarch64"))]
#[inline]
pub fn dot_f32(a: &[f32], b: &[f32]) -> f32 {
    dot_f32_scalar(a, b)
}

#[cfg(target_arch = "aarch64")]
#[inline]
pub fn dot_i8_f32(q: &[i8], x: &[f32]) -> f32 {
    use std::arch::aarch64::{
        vaddvq_f32, vcvtq_f32_s32, vdupq_n_f32, vfmaq_f32, vget_high_s16, vget_low_s16, vld1_s8,
        vld1q_f32, vmovl_s8, vmovl_s16,
    };
    let n = q.len().min(x.len());
    let mut i = 0usize;
    unsafe {
        let mut acc0 = vdupq_n_f32(0.0);
        let mut acc1 = vdupq_n_f32(0.0);
        while i + 8 <= n {
            let q8 = vld1_s8(q.as_ptr().add(i));
            let q16 = vmovl_s8(q8);
            let q32_lo = vmovl_s16(vget_low_s16(q16));
            let q32_hi = vmovl_s16(vget_high_s16(q16));
            let fq0 = vcvtq_f32_s32(q32_lo);
            let fq1 = vcvtq_f32_s32(q32_hi);
            let vx0 = vld1q_f32(x.as_ptr().add(i));
            let vx1 = vld1q_f32(x.as_ptr().add(i + 4));
            acc0 = vfmaq_f32(acc0, fq0, vx0);
            acc1 = vfmaq_f32(acc1, fq1, vx1);
            i += 8;
        }
        let mut sum = vaddvq_f32(acc0) + vaddvq_f32(acc1);
        while i < n {
            sum += f32::from(*q.get_unchecked(i)) * *x.get_unchecked(i);
            i += 1;
        }
        sum
    }
}

#[cfg(not(target_arch = "aarch64"))]
#[inline]
pub fn dot_i8_f32(q: &[i8], x: &[f32]) -> f32 {
    dot_i8_f32_scalar(q, x)
}

pub fn ieee_crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320u32 & mask);
        }
    }
    !crc
}

fn read_u16_le(bytes: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([bytes[off], bytes[off + 1]])
}

fn read_u32_le(bytes: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

fn read_f32_vec(bytes: &[u8], cursor: &mut usize, count: usize) -> Result<Vec<f32>, String> {
    let byte_len = count
        .checked_mul(4)
        .ok_or_else(|| "fastpath.slfp:ERR_DIM_OVERFLOW:Vector length overflow".to_owned())?;
    let end = cursor
        .checked_add(byte_len)
        .filter(|&e| e <= bytes.len())
        .ok_or_else(|| {
            "fastpath.slfp:ERR_TRUNCATED:Unexpected EOF reading f32 tensor".to_owned()
        })?;
    let mut out = Vec::with_capacity(count);
    for chunk in bytes[*cursor..end].chunks_exact(4) {
        let v = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if !v.is_finite() {
            return Err("fastpath.slfp:ERR_NON_FINITE:Tensor contains NaN or Inf".to_owned());
        }
        out.push(v);
    }
    *cursor = end;
    Ok(out)
}

#[inline]
fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x.clamp(-30.0, 30.0)).exp())
}

#[inline]
fn silu(x: f32) -> f32 {
    x * sigmoid(x)
}

fn layer_norm_inplace(x: &mut [f32], gamma: &[f32], beta: &[f32]) {
    let n = x.len() as f32;
    let mean = x.iter().sum::<f32>() / n;
    let var = x
        .iter()
        .map(|&v| {
            let d = v - mean;
            d * d
        })
        .sum::<f32>()
        / n;
    let inv_std = 1.0 / (var + 1e-5).sqrt();
    for i in 0..x.len() {
        x[i] = (x[i] - mean) * inv_std * gamma[i] + beta[i];
    }
}

pub fn softmax<const N: usize>(logits: &[f32; N]) -> [f32; N] {
    let max_v = logits.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let mut out = [0.0f32; N];
    let mut sum = 0.0f32;
    for i in 0..N {
        let e = (logits[i] - max_v).exp();
        out[i] = e;
        sum += e;
    }
    if sum > 0.0 {
        let inv = 1.0 / sum;
        for v in &mut out {
            *v *= inv;
        }
    }
    out
}

#[derive(Clone, Debug)]
pub struct DsConvBlock {
    pub dw_w: QuantMatrix, // [D_MODEL, 3]
    pub dw_b: Vec<f32>,    // [D_MODEL]
    pub ln_gamma: Vec<f32>,
    pub ln_beta: Vec<f32>,
    pub pw_w: QuantMatrix, // [D_MODEL, D_MODEL]
    pub pw_b: Vec<f32>,    // [D_MODEL]
}

#[derive(Clone, Debug)]
pub struct GruLayer {
    pub input_dim: usize,
    pub hidden_dim: usize,
    pub w_ih: QuantMatrix, // [3 * hidden, input]
    pub b_ih: Vec<f32>,    // [3 * hidden]
    pub w_hh: QuantMatrix, // [3 * hidden, hidden]
    pub b_hh: Vec<f32>,    // [3 * hidden]
}

impl GruLayer {
    pub fn step(&self, x: &[f32], h: &mut [f32], gi_buf: &mut [f32], gh_buf: &mut [f32]) {
        let hd = self.hidden_dim;
        self.w_ih.matvec_bias(x, &self.b_ih, gi_buf);
        self.w_hh.matvec_bias(h, &self.b_hh, gh_buf);
        for i in 0..hd {
            let r = sigmoid(gi_buf[i] + gh_buf[i]);
            let z = sigmoid(gi_buf[hd + i] + gh_buf[hd + i]);
            let n = (gi_buf[2 * hd + i] + r * gh_buf[2 * hd + i]).tanh();
            h[i] = (1.0 - z) * n + z * h[i];
        }
    }
}

#[derive(Clone, Debug)]
pub struct SlfpModel {
    pub quant_mode: QuantMode,
    pub token_emb: QuantMatrix, // [263, 96]
    pub emb_ln_gamma: Vec<f32>, // [96]
    pub emb_ln_beta: Vec<f32>,  // [96]
    pub ds_blocks: [DsConvBlock; NUM_DS_BLOCKS],
    pub gru_layers: [GruLayer; NUM_GRU_LAYERS],
    pub head_action_w: QuantMatrix,   // [10, 96]
    pub head_action_b: Vec<f32>,      // [10]
    pub head_bio_exit_w: QuantMatrix, // [8, 96]
    pub head_bio_exit_b: Vec<f32>,    // [8]
    pub head_guard_w: QuantMatrix,    // [11, 96]
    pub head_guard_b: Vec<f32>,       // [11]
}

#[derive(Clone, Debug)]
pub struct TokenStepOutput {
    pub token_id: u16,
    pub action_logits: [f32; NUM_ACTIONS],
    pub bio_logits: [f32; NUM_BIO_TAGS],
    pub early_exit_prob: f32,
    pub reject_prob: f32,
    pub guard_cat_probs: [f32; NUM_GUARD_CATS],
}

#[derive(Clone, Debug)]
pub struct UtteranceOutput {
    pub tokens: Vec<u16>,
    pub steps: Vec<TokenStepOutput>,
    pub action_kind: ActionKind,
    pub action_probs: [f32; NUM_ACTIONS],
    pub max_reject_prob: f32,
    pub guard_cat_max_probs: [f32; NUM_GUARD_CATS],
    pub early_exit_triggered: bool,
}

/// Streaming causal state for token-by-token phoneme inference.
pub struct SlfpStreamingState {
    ds_rings: [VecDeque<[f32; D_MODEL]>; NUM_DS_BLOCKS],
    gru_h: [[f32; D_MODEL]; NUM_GRU_LAYERS],
    consecutive_early_exit: u32,
}

impl Default for SlfpStreamingState {
    fn default() -> Self {
        Self::new()
    }
}

impl SlfpStreamingState {
    pub fn new() -> Self {
        let caps = [
            2 * DS_DILATIONS[0] + 1,
            2 * DS_DILATIONS[1] + 1,
            2 * DS_DILATIONS[2] + 1,
        ];
        let ds_rings = [
            VecDeque::from(vec![[0.0f32; D_MODEL]; caps[0]]),
            VecDeque::from(vec![[0.0f32; D_MODEL]; caps[1]]),
            VecDeque::from(vec![[0.0f32; D_MODEL]; caps[2]]),
        ];
        Self {
            ds_rings,
            gru_h: [[0.0f32; D_MODEL]; NUM_GRU_LAYERS],
            consecutive_early_exit: 0,
        }
    }

    pub fn reset(&mut self) {
        let caps = [
            2 * DS_DILATIONS[0] + 1,
            2 * DS_DILATIONS[1] + 1,
            2 * DS_DILATIONS[2] + 1,
        ];
        for (ring, &cap) in self.ds_rings.iter_mut().zip(caps.iter()) {
            ring.clear();
            for _ in 0..cap {
                ring.push_back([0.0; D_MODEL]);
            }
        }
        self.gru_h = [[0.0f32; D_MODEL]; NUM_GRU_LAYERS];
        self.consecutive_early_exit = 0;
    }

    pub fn early_exit_triggered(&self) -> bool {
        self.consecutive_early_exit >= 2
    }
}

impl SlfpModel {
    pub fn zeroed(quant_mode: QuantMode) -> Self {
        let ds_block = || DsConvBlock {
            dw_w: QuantMatrix::zeros(D_MODEL, 3, quant_mode),
            dw_b: vec![0.0; D_MODEL],
            ln_gamma: vec![1.0; D_MODEL],
            ln_beta: vec![0.0; D_MODEL],
            pw_w: QuantMatrix::zeros(D_MODEL, D_MODEL, quant_mode),
            pw_b: vec![0.0; D_MODEL],
        };
        let gru = || GruLayer {
            input_dim: D_MODEL,
            hidden_dim: D_MODEL,
            w_ih: QuantMatrix::zeros(3 * D_MODEL, D_MODEL, quant_mode),
            b_ih: vec![0.0; 3 * D_MODEL],
            w_hh: QuantMatrix::zeros(3 * D_MODEL, D_MODEL, quant_mode),
            b_hh: vec![0.0; 3 * D_MODEL],
        };
        Self {
            quant_mode,
            token_emb: QuantMatrix::zeros(VOCAB_SIZE, D_MODEL, quant_mode),
            emb_ln_gamma: vec![1.0; D_MODEL],
            emb_ln_beta: vec![0.0; D_MODEL],
            ds_blocks: [ds_block(), ds_block(), ds_block()],
            gru_layers: [gru(), gru()],
            head_action_w: QuantMatrix::zeros(NUM_ACTIONS, D_MODEL, quant_mode),
            head_action_b: vec![0.0; NUM_ACTIONS],
            head_bio_exit_w: QuantMatrix::zeros(NUM_BIO_EXIT_LOGITS, D_MODEL, quant_mode),
            head_bio_exit_b: vec![0.0; NUM_BIO_EXIT_LOGITS],
            head_guard_w: QuantMatrix::zeros(NUM_GUARD_LOGITS, D_MODEL, quant_mode),
            head_guard_b: vec![0.0; NUM_GUARD_LOGITS],
        }
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() < SLFP_HEADER_SIZE {
            return Err(format!(
                "fastpath.slfp:ERR_HEADER_TOO_SHORT:Expected at least {SLFP_HEADER_SIZE} bytes, got {}",
                bytes.len()
            ));
        }
        if bytes[0..4] != SLFP_MAGIC {
            return Err("fastpath.slfp:ERR_BAD_MAGIC:Invalid SLFP magic bytes".to_owned());
        }
        let version = read_u16_le(bytes, 4);
        if version != SLFP_VERSION {
            return Err(format!(
                "fastpath.slfp:ERR_UNSUPPORTED_VERSION:Expected v{SLFP_VERSION}, got v{version}"
            ));
        }
        let quant_mode = QuantMode::from_u16(read_u16_le(bytes, 6))?;
        let vocab_size = usize::from(read_u16_le(bytes, 8));
        let d_model = usize::from(read_u16_le(bytes, 10));
        let num_ds = usize::from(bytes[12]);
        let num_gru = usize::from(bytes[13]);
        let num_actions = usize::from(bytes[14]);
        let num_bio_tags = usize::from(bytes[15]);
        let num_guard_cats = usize::from(bytes[16]);

        if vocab_size != VOCAB_SIZE
            || d_model != D_MODEL
            || num_ds != NUM_DS_BLOCKS
            || num_gru != NUM_GRU_LAYERS
            || num_actions != NUM_ACTIONS
            || num_bio_tags != NUM_BIO_TAGS
            || num_guard_cats != NUM_GUARD_CATS
        {
            return Err(format!(
                "fastpath.slfp:ERR_DIM_MISMATCH:Unexpected model dims ({vocab_size},{d_model},{num_ds},{num_gru},{num_actions},{num_bio_tags},{num_guard_cats})"
            ));
        }

        let weights_offset = read_u32_le(bytes, 20) as usize;
        let weights_len = read_u32_le(bytes, 24) as usize;
        let expected_crc = read_u32_le(bytes, 28);

        if weights_offset != SLFP_HEADER_SIZE {
            return Err("fastpath.slfp:ERR_BAD_OFFSET:Invalid weights_offset".to_owned());
        }
        let weights_end = weights_offset
            .checked_add(weights_len)
            .ok_or_else(|| "fastpath.slfp:ERR_BAD_OFFSET:weights section overflow".to_owned())?;
        if weights_end != bytes.len() {
            return Err(format!(
                "fastpath.slfp:ERR_LENGTH_MISMATCH:Expected {weights_end} bytes from header, got {}",
                bytes.len()
            ));
        }

        // Verify IEEE CRC32 over header[0..28] + payload
        let mut crc_input = Vec::with_capacity(28 + weights_len);
        crc_input.extend_from_slice(&bytes[0..28]);
        crc_input.extend_from_slice(&bytes[weights_offset..weights_end]);
        let actual_crc = ieee_crc32(&crc_input);
        if actual_crc != expected_crc {
            return Err(format!(
                "fastpath.slfp:ERR_CRC32_MISMATCH:expected={expected_crc:#010x} actual={actual_crc:#010x}"
            ));
        }

        let mut cur = weights_offset;
        let token_emb = QuantMatrix::read_from(bytes, &mut cur, VOCAB_SIZE, D_MODEL, quant_mode)?;
        let emb_ln_gamma = read_f32_vec(bytes, &mut cur, D_MODEL)?;
        let emb_ln_beta = read_f32_vec(bytes, &mut cur, D_MODEL)?;

        let mut ds_vec = Vec::with_capacity(NUM_DS_BLOCKS);
        for _ in 0..NUM_DS_BLOCKS {
            let dw_w = QuantMatrix::read_from(bytes, &mut cur, D_MODEL, 3, quant_mode)?;
            let dw_b = read_f32_vec(bytes, &mut cur, D_MODEL)?;
            let ln_gamma = read_f32_vec(bytes, &mut cur, D_MODEL)?;
            let ln_beta = read_f32_vec(bytes, &mut cur, D_MODEL)?;
            let pw_w = QuantMatrix::read_from(bytes, &mut cur, D_MODEL, D_MODEL, quant_mode)?;
            let pw_b = read_f32_vec(bytes, &mut cur, D_MODEL)?;
            ds_vec.push(DsConvBlock {
                dw_w,
                dw_b,
                ln_gamma,
                ln_beta,
                pw_w,
                pw_b,
            });
        }
        let ds_blocks: [DsConvBlock; NUM_DS_BLOCKS] = ds_vec
            .try_into()
            .map_err(|_| "fastpath.slfp:ERR_INTERNAL:DS block count mismatch".to_owned())?;

        let mut gru_vec = Vec::with_capacity(NUM_GRU_LAYERS);
        for _ in 0..NUM_GRU_LAYERS {
            let w_ih = QuantMatrix::read_from(bytes, &mut cur, 3 * D_MODEL, D_MODEL, quant_mode)?;
            let b_ih = read_f32_vec(bytes, &mut cur, 3 * D_MODEL)?;
            let w_hh = QuantMatrix::read_from(bytes, &mut cur, 3 * D_MODEL, D_MODEL, quant_mode)?;
            let b_hh = read_f32_vec(bytes, &mut cur, 3 * D_MODEL)?;
            gru_vec.push(GruLayer {
                input_dim: D_MODEL,
                hidden_dim: D_MODEL,
                w_ih,
                b_ih,
                w_hh,
                b_hh,
            });
        }
        let gru_layers: [GruLayer; NUM_GRU_LAYERS] = gru_vec
            .try_into()
            .map_err(|_| "fastpath.slfp:ERR_INTERNAL:GRU count mismatch".to_owned())?;

        let head_action_w =
            QuantMatrix::read_from(bytes, &mut cur, NUM_ACTIONS, D_MODEL, quant_mode)?;
        let head_action_b = read_f32_vec(bytes, &mut cur, NUM_ACTIONS)?;
        let head_bio_exit_w =
            QuantMatrix::read_from(bytes, &mut cur, NUM_BIO_EXIT_LOGITS, D_MODEL, quant_mode)?;
        let head_bio_exit_b = read_f32_vec(bytes, &mut cur, NUM_BIO_EXIT_LOGITS)?;
        let head_guard_w =
            QuantMatrix::read_from(bytes, &mut cur, NUM_GUARD_LOGITS, D_MODEL, quant_mode)?;
        let head_guard_b = read_f32_vec(bytes, &mut cur, NUM_GUARD_LOGITS)?;

        if cur != weights_end {
            return Err(format!(
                "fastpath.slfp:ERR_TRAILING_BYTES:consumed {cur} != {weights_end}"
            ));
        }

        Ok(Self {
            quant_mode,
            token_emb,
            emb_ln_gamma,
            emb_ln_beta,
            ds_blocks,
            gru_layers,
            head_action_w,
            head_action_b,
            head_bio_exit_w,
            head_bio_exit_b,
            head_guard_w,
            head_guard_b,
        })
    }

    pub fn serialize_slfp_v2(&self) -> Vec<u8> {
        let mut payload = Vec::new();
        self.token_emb.write_to(&mut payload);
        write_f32_slice(&mut payload, &self.emb_ln_gamma);
        write_f32_slice(&mut payload, &self.emb_ln_beta);
        for blk in &self.ds_blocks {
            blk.dw_w.write_to(&mut payload);
            write_f32_slice(&mut payload, &blk.dw_b);
            write_f32_slice(&mut payload, &blk.ln_gamma);
            write_f32_slice(&mut payload, &blk.ln_beta);
            blk.pw_w.write_to(&mut payload);
            write_f32_slice(&mut payload, &blk.pw_b);
        }
        for gru in &self.gru_layers {
            gru.w_ih.write_to(&mut payload);
            write_f32_slice(&mut payload, &gru.b_ih);
            gru.w_hh.write_to(&mut payload);
            write_f32_slice(&mut payload, &gru.b_hh);
        }
        self.head_action_w.write_to(&mut payload);
        write_f32_slice(&mut payload, &self.head_action_b);
        self.head_bio_exit_w.write_to(&mut payload);
        write_f32_slice(&mut payload, &self.head_bio_exit_b);
        self.head_guard_w.write_to(&mut payload);
        write_f32_slice(&mut payload, &self.head_guard_b);

        let mut header_no_crc = Vec::with_capacity(28);
        header_no_crc.extend_from_slice(&SLFP_MAGIC);
        header_no_crc.extend_from_slice(&SLFP_VERSION.to_le_bytes());
        header_no_crc.extend_from_slice(&(self.quant_mode as u16).to_le_bytes());
        header_no_crc.extend_from_slice(&(VOCAB_SIZE as u16).to_le_bytes());
        header_no_crc.extend_from_slice(&(D_MODEL as u16).to_le_bytes());
        header_no_crc.push(NUM_DS_BLOCKS as u8);
        header_no_crc.push(NUM_GRU_LAYERS as u8);
        header_no_crc.push(NUM_ACTIONS as u8);
        header_no_crc.push(NUM_BIO_TAGS as u8);
        header_no_crc.push(NUM_GUARD_CATS as u8);
        header_no_crc.extend_from_slice(&[0u8; 3]);
        header_no_crc.extend_from_slice(&(SLFP_HEADER_SIZE as u32).to_le_bytes());
        header_no_crc.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        debug_assert_eq!(header_no_crc.len(), 28);

        let mut crc_buf = Vec::with_capacity(28 + payload.len());
        crc_buf.extend_from_slice(&header_no_crc);
        crc_buf.extend_from_slice(&payload);
        let crc = ieee_crc32(&crc_buf);

        let mut out = Vec::with_capacity(SLFP_HEADER_SIZE + payload.len());
        out.extend_from_slice(&header_no_crc);
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&payload);
        out
    }

    /// Consumes one 263-vocab phoneme token causally and emits multi-task predictions.
    pub fn step_token(&self, state: &mut SlfpStreamingState, raw_tok: u16) -> TokenStepOutput {
        let tok_id = if (raw_tok as usize) < VOCAB_SIZE {
            raw_tok
        } else {
            UNK_ID
        };

        let mut h = [0.0f32; D_MODEL];
        self.token_emb.row_into(tok_id as usize, &mut h);
        layer_norm_inplace(&mut h, &self.emb_ln_gamma, &self.emb_ln_beta);

        // 3× Causal dilated DS-Conv blocks
        for (b_idx, blk) in self.ds_blocks.iter().enumerate() {
            let dil = DS_DILATIONS[b_idx];
            let ring = &mut state.ds_rings[b_idx];
            ring.pop_front();
            ring.push_back(h);
            let len = ring.len();
            let p0 = &ring[len - 1 - 2 * dil];
            let p1 = &ring[len - 1 - dil];
            let p2 = &ring[len - 1];

            let mut dw = [0.0f32; D_MODEL];
            match &blk.dw_w {
                QuantMatrix::F32 { data, .. } => {
                    for c in 0..D_MODEL {
                        let base = c * 3;
                        dw[c] = blk.dw_b[c]
                            + data[base] * p0[c]
                            + data[base + 1] * p1[c]
                            + data[base + 2] * p2[c];
                    }
                }
                QuantMatrix::Int8 { scales, data, .. } => {
                    for c in 0..D_MODEL {
                        let base = c * 3;
                        let s = scales[c];
                        dw[c] = blk.dw_b[c]
                            + s * (f32::from(data[base]) * p0[c]
                                + f32::from(data[base + 1]) * p1[c]
                                + f32::from(data[base + 2]) * p2[c]);
                    }
                }
            }
            layer_norm_inplace(&mut dw, &blk.ln_gamma, &blk.ln_beta);
            for v in &mut dw {
                *v = silu(*v);
            }
            let mut pw = [0.0f32; D_MODEL];
            blk.pw_w.matvec_bias(&dw, &blk.pw_b, &mut pw);
            for c in 0..D_MODEL {
                h[c] += pw[c];
            }
        }

        // 2× UniGRU layers
        let mut gi = [0.0f32; 3 * D_MODEL];
        let mut gh = [0.0f32; 3 * D_MODEL];
        self.gru_layers[0].step(&h, &mut state.gru_h[0], &mut gi, &mut gh);
        let h0 = state.gru_h[0];
        self.gru_layers[1].step(&h0, &mut state.gru_h[1], &mut gi, &mut gh);
        let h_final = &state.gru_h[1];

        let mut action_logits = [0.0f32; NUM_ACTIONS];
        self.head_action_w
            .matvec_bias(h_final, &self.head_action_b, &mut action_logits);

        let mut bio_exit = [0.0f32; NUM_BIO_EXIT_LOGITS];
        self.head_bio_exit_w
            .matvec_bias(h_final, &self.head_bio_exit_b, &mut bio_exit);
        let mut bio_logits = [0.0f32; NUM_BIO_TAGS];
        bio_logits.copy_from_slice(&bio_exit[..NUM_BIO_TAGS]);
        let early_exit_prob = sigmoid(bio_exit[NUM_BIO_TAGS]);
        if early_exit_prob > 0.90 {
            state.consecutive_early_exit = state.consecutive_early_exit.saturating_add(1);
        } else {
            state.consecutive_early_exit = 0;
        }

        let mut guard_logits = [0.0f32; NUM_GUARD_LOGITS];
        self.head_guard_w
            .matvec_bias(h_final, &self.head_guard_b, &mut guard_logits);
        let reject_prob = sigmoid(guard_logits[0]);
        let mut guard_cat_probs = [0.0f32; NUM_GUARD_CATS];
        for i in 0..NUM_GUARD_CATS {
            guard_cat_probs[i] = sigmoid(guard_logits[1 + i]);
        }

        TokenStepOutput {
            token_id: tok_id,
            action_logits,
            bio_logits,
            early_exit_prob,
            reject_prob,
            guard_cat_probs,
        }
    }

    /// Runs a complete phoneme sequence end-to-end and produces an utterance summary.
    pub fn forward_sequence(&self, tokens: &[u16]) -> UtteranceOutput {
        let mut st = SlfpStreamingState::new();
        let mut steps = Vec::with_capacity(tokens.len());
        for &tok in tokens {
            steps.push(self.step_token(&mut st, tok));
        }
        self.finalize_utterance(steps)
    }

    /// Aggregates streaming token outputs into an utterance-level decision summary.
    pub fn finalize_utterance(&self, steps: Vec<TokenStepOutput>) -> UtteranceOutput {
        if steps.is_empty() {
            let mut probs = [0.0f32; NUM_ACTIONS];
            probs[ActionKind::NonControlEscalate as usize] = 1.0;
            return UtteranceOutput {
                tokens: Vec::new(),
                steps,
                action_kind: ActionKind::NonControlEscalate,
                action_probs: probs,
                max_reject_prob: 1.0,
                guard_cat_max_probs: [0.0; NUM_GUARD_CATS],
                early_exit_triggered: false,
            };
        }

        let last = steps.last().unwrap();
        let action_probs = softmax(&last.action_logits);
        let (best_act, _) = action_probs
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap_or((ActionKind::NonControlEscalate as usize, &1.0));

        let mut max_reject_prob = 0.0f32;
        let mut guard_cat_max_probs = [0.0f32; NUM_GUARD_CATS];
        let mut consec_ee = 0u32;
        let mut early_exit_triggered = false;
        let mut tokens = Vec::with_capacity(steps.len());

        // Aggregate neural guardrail probabilities over the final resolved tail window (last 2 steps)
        // so transient incomplete-prefix spikes (e.g. "打开客厅" before "灯" arrives) never false-reject
        // a valid command, while full-utterance negatives remain rejected at the tail AND deterministic
        // phoneme/text guardrails scan the entire token sequence from index 0.
        let tail_start = steps.len().saturating_sub(2);
        for (idx, s) in steps.iter().enumerate() {
            tokens.push(s.token_id);
            if idx >= tail_start {
                if s.reject_prob > max_reject_prob {
                    max_reject_prob = s.reject_prob;
                }
                for i in 0..NUM_GUARD_CATS {
                    if s.guard_cat_probs[i] > guard_cat_max_probs[i] {
                        guard_cat_max_probs[i] = s.guard_cat_probs[i];
                    }
                }
            }
            if s.early_exit_prob > 0.90 {
                consec_ee += 1;
                if consec_ee >= 2 {
                    early_exit_triggered = true;
                }
            } else {
                consec_ee = 0;
            }
        }

        UtteranceOutput {
            tokens,
            steps,
            action_kind: ActionKind::from_index(best_act),
            action_probs,
            max_reject_prob,
            guard_cat_max_probs,
            early_exit_triggered,
        }
    }
}

fn write_f32_slice(out: &mut Vec<u8>, data: &[f32]) {
    for &v in data {
        out.extend_from_slice(&v.to_le_bytes());
    }
}
