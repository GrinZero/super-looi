"""
Exports `FastPathPhonemeModelV2` to the pure-Rust `.slfp` v2 binary format with IEEE CRC32.
Matches `apps/nsh/src/audio/fastpath/model.rs` byte-for-byte.
"""

from __future__ import annotations

import struct
import zlib
from typing import Tuple

import numpy as np
import torch

from model_v2 import (
    D_MODEL,
    DILATIONS,
    FastPathPhonemeModelV2,
    NUM_ACTIONS,
    NUM_BIO_TAGS,
    NUM_GRU_LAYERS,
    NUM_GUARD_CATS,
    VOCAB_SIZE,
)

SLFP_MAGIC = b"SLFP"
SLFP_VERSION = 2
SLFP_HEADER_SIZE = 32


def _write_f32_vec(buf: bytearray, arr: np.ndarray) -> None:
    buf.extend(np.asarray(arr, dtype="<f4").ravel().tobytes())


def _write_quant_matrix(buf: bytearray, mat_2d: np.ndarray, quant_mode: int) -> None:
    arr = np.asarray(mat_2d, dtype=np.float32)
    assert arr.ndim == 2
    rows, cols = arr.shape
    if quant_mode == 0:
        buf.extend(arr.astype("<f4").ravel().tobytes())
    elif quant_mode == 1:
        max_abs = np.max(np.abs(arr), axis=1)
        scales = np.where(max_abs > 1e-12, max_abs / 127.0, 1.0).astype(np.float32)
        q = np.clip(np.rint(arr / scales[:, None]), -127.0, 127.0).astype(np.int8)
        buf.extend(scales.astype("<f4").tobytes())
        buf.extend(q.ravel().tobytes())
    else:
        raise ValueError(f"Unsupported quant_mode={quant_mode}")


def _write_gru_layer(
    buf: bytearray,
    w_ih: np.ndarray,
    b_ih: np.ndarray,
    w_hh: np.ndarray,
    b_hh: np.ndarray,
    quant_mode: int,
) -> None:
    _write_quant_matrix(buf, w_ih, quant_mode)
    _write_f32_vec(buf, b_ih)
    _write_quant_matrix(buf, w_hh, quant_mode)
    _write_f32_vec(buf, b_hh)


def serialize_slfp_v2(model: FastPathPhonemeModelV2, quant_mode: int = 1) -> Tuple[bytes, int]:
    sd = {k: v.detach().cpu().float().numpy() for k, v in model.state_dict().items()}
    payload = bytearray()

    # 1. Token embedding + LayerNorm
    _write_quant_matrix(payload, sd["token_emb.weight"], quant_mode)  # [263, 96]
    _write_f32_vec(payload, sd["emb_ln.weight"])
    _write_f32_vec(payload, sd["emb_ln.bias"])

    # 2. 3x Causal DS-Conv blocks (dilations [1, 2, 4])
    for i in range(len(DILATIONS)):
        p = f"ds_blocks.{i}"
        _write_quant_matrix(payload, sd[f"{p}.dw_conv.weight"].reshape(D_MODEL, 3), quant_mode)
        _write_f32_vec(payload, sd[f"{p}.dw_conv.bias"])
        _write_f32_vec(payload, sd[f"{p}.ln.weight"])
        _write_f32_vec(payload, sd[f"{p}.ln.bias"])
        _write_quant_matrix(payload, sd[f"{p}.pw_conv.weight"].reshape(D_MODEL, D_MODEL), quant_mode)
        _write_f32_vec(payload, sd[f"{p}.pw_conv.bias"])

    # 3. 2x UniGRU layers
    for layer in range(NUM_GRU_LAYERS):
        _write_gru_layer(
            payload,
            sd[f"gru.weight_ih_l{layer}"],
            sd[f"gru.bias_ih_l{layer}"],
            sd[f"gru.weight_hh_l{layer}"],
            sd[f"gru.bias_hh_l{layer}"],
            quant_mode,
        )

    # 4. 3 Output heads: action, bio_exit, guard
    for head in ("head_action", "head_bio_exit", "head_guard"):
        _write_quant_matrix(payload, sd[f"{head}.weight"], quant_mode)
        _write_f32_vec(payload, sd[f"{head}.bias"])

    weights_offset = SLFP_HEADER_SIZE
    weights_len = len(payload)

    header_no_crc = struct.pack(
        "<4sHHHHBBBBBBBBII",
        SLFP_MAGIC,
        SLFP_VERSION,
        quant_mode,
        VOCAB_SIZE,
        D_MODEL,
        len(DILATIONS),
        NUM_GRU_LAYERS,
        NUM_ACTIONS,
        NUM_BIO_TAGS,
        NUM_GUARD_CATS,
        0, 0, 0,  # reserved
        weights_offset,
        weights_len,
    )
    assert len(header_no_crc) == 28
    crc = zlib.crc32(header_no_crc)
    crc = zlib.crc32(payload, crc) & 0xFFFFFFFF

    full = header_no_crc + struct.pack("<I", crc) + bytes(payload)
    assert len(full) == SLFP_HEADER_SIZE + weights_len
    return full, crc


if __name__ == "__main__":
    m = FastPathPhonemeModelV2()
    raw, crc = serialize_slfp_v2(m, quant_mode=1)
    print(f"SLFP v2 INT8 size: {len(raw)} bytes ({len(raw)/1024:.1f} KB), CRC32=0x{crc:08x}")
