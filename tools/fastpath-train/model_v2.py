"""
SLFP v2 Causal Phoneme-Stream Fast-Brain Model (PyTorch), matching
`apps/nsh/src/audio/fastpath/model.rs` bit-for-bit.

Operates on the 263-token tone-marked Mandarin + English ARPAbet phoneme stream emitted by
the bundled pretrained 3M Zipformer acoustic foundation (`sherpa-onnx-kws-zipformer-zh-en-3M`).
Zero acoustic domain gap, ~178 KB INT8, <0.4 ms pure-Rust CPU inference per utterance.
"""

from __future__ import annotations

import torch
import torch.nn as nn
import torch.nn.functional as F

VOCAB_SIZE = 263
D_MODEL = 96
DILATIONS = (1, 2, 4)
NUM_GRU_LAYERS = 2
NUM_ACTIONS = 10
NUM_BIO_TAGS = 7
NUM_BIO_EXIT_LOGITS = NUM_BIO_TAGS + 1  # 7 BIO + 1 streaming early_exit
NUM_GUARD_CATS = 10
NUM_GUARD_LOGITS = 1 + NUM_GUARD_CATS   # 1 global reject + 10 guardrail categories


class CausalDsConvBlock(nn.Module):
    def __init__(self, d_model: int, dilation: int) -> None:
        super().__init__()
        self.dilation = dilation
        self.dw_conv = nn.Conv1d(d_model, d_model, kernel_size=3, dilation=dilation, groups=d_model)
        self.ln = nn.LayerNorm(d_model, eps=1e-5)
        self.pw_conv = nn.Conv1d(d_model, d_model, kernel_size=1)

    def forward(self, h: torch.Tensor) -> torch.Tensor:
        # h: [B, C, L]
        padded = F.pad(h, (2 * self.dilation, 0))
        x = self.dw_conv(padded)
        x = self.ln(x.transpose(1, 2)).transpose(1, 2)
        x = F.silu(x)
        x = self.pw_conv(x)
        return h + x


class FastPathPhonemeModelV2(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.token_emb = nn.Embedding(VOCAB_SIZE, D_MODEL)
        self.emb_ln = nn.LayerNorm(D_MODEL, eps=1e-5)
        self.ds_blocks = nn.ModuleList([CausalDsConvBlock(D_MODEL, d) for d in DILATIONS])
        self.gru = nn.GRU(D_MODEL, D_MODEL, num_layers=NUM_GRU_LAYERS, batch_first=True)

        self.head_action = nn.Linear(D_MODEL, NUM_ACTIONS)
        self.head_bio_exit = nn.Linear(D_MODEL, NUM_BIO_EXIT_LOGITS)
        self.head_guard = nn.Linear(D_MODEL, NUM_GUARD_LOGITS)

    def forward(
        self,
        token_ids: torch.Tensor,
        lengths: torch.Tensor | None = None,
        dropout_p: float = 0.0,
    ) -> dict[str, torch.Tensor]:
        """
        token_ids: [B, L] int64 in [0, 262]
        lengths: [B] int64 (>= 1)
        """
        bsz, seq_len = token_ids.shape
        device = token_ids.device

        x = self.emb_ln(self.token_emb(token_ids))  # [B, L, D]
        if dropout_p > 0.0 and self.training:
            x = F.dropout(x, p=dropout_p, training=True)

        x_c = x.transpose(1, 2)  # [B, D, L]
        for blk in self.ds_blocks:
            x_c = blk(x_c)
            if dropout_p > 0.0 and self.training:
                x_c = F.dropout(x_c, p=dropout_p * 0.75, training=True)

        h_seq, _ = self.gru(x_c.transpose(1, 2))  # [B, L, D]
        if dropout_p > 0.0 and self.training:
            h_seq = F.dropout(h_seq, p=dropout_p, training=True)

        action_logits = self.head_action(h_seq)       # [B, L, 10]
        bio_exit = self.head_bio_exit(h_seq)          # [B, L, 8]
        bio_logits = bio_exit[..., :NUM_BIO_TAGS]     # [B, L, 7]
        early_exit_logit = bio_exit[..., NUM_BIO_TAGS]  # [B, L]
        guard_logits = self.head_guard(h_seq)         # [B, L, 11]
        reject_logit = guard_logits[..., 0]           # [B, L]
        guard_cat_logits = guard_logits[..., 1:]      # [B, L, 10]

        if lengths is None:
            lengths = torch.full((bsz,), seq_len, dtype=torch.long, device=device)
        else:
            lengths = torch.clamp(lengths, min=1, max=seq_len)

        last_idx = (lengths - 1).view(bsz, 1, 1).expand(bsz, 1, NUM_ACTIONS)
        utt_action_logits = action_logits.gather(1, last_idx).squeeze(1)  # [B, 10]
        valid_mask = (torch.arange(seq_len, device=device).unsqueeze(0) < lengths.unsqueeze(1)).float()

        return {
            "action_logits": action_logits,
            "utt_action_logits": utt_action_logits,
            "bio_logits": bio_logits,
            "early_exit_logit": early_exit_logit,
            "reject_logit": reject_logit,
            "guard_cat_logits": guard_cat_logits,
            "lengths": lengths,
            "valid_mask": valid_mask,
        }
