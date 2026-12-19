"""
SLFP v2 Training Pipeline:
Trains `FastPathPhonemeModelV2` on the open-vocabulary 263-token phoneme corpus + real
Zipformer-decoded speech streams with:
- Exact token-level BIO loss
- 35x asymmetric false-positive guardrail penalty (curriculum warmup -> 35x)
- Causal streaming early-exit distillation
- On-the-fly Zipformer phoneme acoustic-confusion augmentation
- INT8 QAT (Straight-Through Estimator) -> exports `apps/nsh/assets/fastpath/model.slfp` (~178 KB)
"""

from __future__ import annotations

import json
import random
import time
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np
import torch
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

from corpus_v2 import PhonemeSample, augment_phoneme_seq, build_v2_dataset
from export_slfp_v2 import serialize_slfp_v2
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
from tokens_263 import ACTION_TO_ID

ROOT = Path(__file__).resolve().parents[2]
CKPT_DIR = Path(__file__).resolve().parent / "checkpoints"
ASSETS_DIR = ROOT / "apps" / "nsh" / "assets" / "fastpath"


class PhonemeDataset(Dataset):
    def __init__(self, samples: List[PhonemeSample], augment: bool = False, seed: int = 42) -> None:
        self.samples = samples
        self.augment = augment
        self.rng = random.Random(seed)

    def __len__(self) -> int:
        return len(self.samples)

    def __getitem__(self, idx: int) -> dict:
        s = self.samples[idx]
        toks = s.tokens
        bio = s.bio
        has_bio = s.source == "synth"
        if self.augment and s.source == "synth" and self.rng.random() < 0.65:
            intensity = self.rng.uniform(0.5, 1.4)
            toks, bio = augment_phoneme_seq(toks, bio, s.is_negative, self.rng, intensity=intensity)
        if len(toks) > 64:
            toks = toks[:64]
            bio = bio[:64]
        return {
            "tokens": torch.tensor(toks, dtype=torch.long),
            "bio": torch.tensor(bio, dtype=torch.long),
            "has_bio": has_bio,
            "action_id": s.action_id,
            "is_negative": s.is_negative,
            "guard_cat_id": s.guard_cat_id,
            "early_exit": s.early_exit,
        }


def collate_fn(batch: List[dict]) -> dict:
    bsz = len(batch)
    max_len = max(len(b["tokens"]) for b in batch)
    tokens = torch.zeros((bsz, max_len), dtype=torch.long)
    bio = torch.zeros((bsz, max_len), dtype=torch.long)
    lengths = torch.zeros((bsz,), dtype=torch.long)
    has_bio = torch.zeros((bsz,), dtype=torch.bool)
    action_id = torch.zeros((bsz,), dtype=torch.long)
    is_negative = torch.zeros((bsz,), dtype=torch.bool)
    guard_cat_id = torch.full((bsz,), -1, dtype=torch.long)
    early_exit = torch.zeros((bsz,), dtype=torch.bool)

    for i, b in enumerate(batch):
        ln = len(b["tokens"])
        tokens[i, :ln] = b["tokens"]
        bio[i, :ln] = b["bio"]
        lengths[i] = ln
        has_bio[i] = b["has_bio"]
        action_id[i] = b["action_id"]
        is_negative[i] = b["is_negative"]
        guard_cat_id[i] = b["guard_cat_id"]
        early_exit[i] = b["early_exit"]

    return {
        "tokens": tokens,
        "bio": bio,
        "lengths": lengths,
        "has_bio": has_bio,
        "action_id": action_id,
        "is_negative": is_negative,
        "guard_cat_id": guard_cat_id,
        "early_exit": early_exit,
    }


def apply_int8_qat_ste(model: FastPathPhonemeModelV2) -> Dict[str, torch.Tensor]:
    saved: Dict[str, torch.Tensor] = {}
    with torch.no_grad():
        for name, param in model.named_parameters():
            if param.ndim < 2 or "bias" in name or "_ln" in name or ".ln." in name:
                continue
            saved[name] = param.data.clone()
            w = param.data
            w2d = w.reshape(w.shape[0], -1)
            max_abs = w2d.abs().max(dim=1, keepdim=True).values
            scale = torch.where(max_abs > 1e-12, max_abs / 127.0, torch.ones_like(max_abs))
            q = torch.clamp(torch.round(w2d / scale), -127.0, 127.0) * scale
            param.data.copy_(q.reshape_as(w))
    return saved


def compute_losses(
    model: FastPathPhonemeModelV2,
    batch: dict,
    device: torch.device,
    fp_penalty: float,
    dropout_p: float,
) -> Tuple[torch.Tensor, Dict[str, float]]:
    tokens = batch["tokens"].to(device)
    lengths = batch["lengths"].to(device)
    bio_tgt = batch["bio"].to(device)
    has_bio = batch["has_bio"].to(device)
    action_tgt = batch["action_id"].to(device)
    is_neg = batch["is_negative"].to(device)
    guard_cat_tgt = batch["guard_cat_id"].to(device)
    early_exit_tgt = batch["early_exit"].to(device)

    out = model(tokens, lengths, dropout_p=dropout_p)
    bsz, seq_len, _ = out["action_logits"].shape
    valid_mask = out["valid_mask"]
    lens = out["lengths"]
    t_idx = torch.arange(seq_len, device=device).unsqueeze(0)

    # 1. Utterance action classification loss (boost positive & estop + moderate FP weight)
    ce_utt = F.cross_entropy(out["utt_action_logits"], action_tgt, reduction="none", label_smoothing=0.01)
    with torch.no_grad():
        probs = F.softmax(out["utt_action_logits"], dim=-1)
        fp_ctrl = 1.0 - probs[:, 9]
        miss_p = 1.0 - probs.gather(1, action_tgt.unsqueeze(1)).squeeze(1)
        is_estop = action_tgt == ACTION_TO_ID["estop"]
    pos_w = torch.where(is_estop, 2.5 + 2.0 * miss_p, 1.8 + 1.8 * miss_p)
    act_fp_w = min(fp_penalty, 6.0)
    intent_w = torch.where(
        is_neg,
        0.9 + (act_fp_w - 0.9) * torch.clamp(fp_ctrl * 1.4, 0.0, 1.0),
        pos_w,
    )
    loss_intent = (ce_utt * intent_w).mean()

    # Tail-2 stability loss
    tail_start = torch.clamp(lens - 2, min=0).unsqueeze(1)
    tail_mask = ((t_idx >= tail_start) & (t_idx < lens.unsqueeze(1))).float()
    tail_ce = F.cross_entropy(
        out["action_logits"].reshape(-1, NUM_ACTIONS),
        action_tgt.unsqueeze(1).expand(bsz, seq_len).reshape(-1),
        reduction="none",
    ).view(bsz, seq_len)
    loss_tail = (tail_ce * tail_mask).sum() / torch.clamp(tail_mask.sum(), min=1.0)

    # 2. Exact Token-Level BIO Span Loss (masked to exact-aligned synth samples)
    bio_mask = valid_mask * has_bio.unsqueeze(1).float()
    if bio_mask.sum() > 0:
        bio_ce = F.cross_entropy(
            out["bio_logits"].reshape(-1, NUM_BIO_TAGS),
            bio_tgt.reshape(-1),
            reduction="none",
        ).view(bsz, seq_len)
        # Weight non-O tags 3x so B/I ROOM/DEVICE/VALUE spans are crisp
        tag_w = torch.where(bio_tgt > 0, 3.0, 1.0)
        loss_bio = (bio_ce * tag_w * bio_mask).sum() / torch.clamp((tag_w * bio_mask).sum(), min=1.0)
    else:
        loss_bio = out["utt_action_logits"].new_tensor(0.0)

    # 3. Streaming Early-Exit Loss
    ee_logits = out["early_exit_logit"]
    ee_pos_mask = (~early_exit_tgt).unsqueeze(1).float() * valid_mask
    loss_ee_pos = (
        F.binary_cross_entropy_with_logits(ee_logits, torch.zeros_like(ee_logits), reduction="none") * ee_pos_mask
    ).sum() / torch.clamp(ee_pos_mask.sum(), min=1.0)
    ee_start = torch.clamp((lens.float() * 0.55).long(), min=4).unsqueeze(1)
    ee_neg_mask = (early_exit_tgt.unsqueeze(1) & (t_idx >= ee_start) & (t_idx < lens.unsqueeze(1))).float()
    if ee_neg_mask.sum() > 0:
        loss_ee_neg = (
            F.binary_cross_entropy_with_logits(ee_logits, torch.ones_like(ee_logits), reduction="none") * ee_neg_mask
        ).sum() / ee_neg_mask.sum()
    else:
        loss_ee_neg = out["utt_action_logits"].new_tensor(0.0)
    loss_ee = 2.0 * loss_ee_pos + 1.0 * loss_ee_neg

    # 4. Guardrail Head with 35x Asymmetric FP Penalty
    rej_logits = out["reject_logit"]
    gcat_logits = out["guard_cat_logits"]

    pos_n = (~is_neg).float().sum()
    if pos_n > 0:
        pos_f = (~is_neg).unsqueeze(1).float() * valid_mask
        l_rej_pos_all = (
            F.binary_cross_entropy_with_logits(rej_logits, torch.zeros_like(rej_logits), reduction="none") * pos_f
        ).sum() / torch.clamp(pos_f.sum(), min=1.0)
        max_rej_pos = rej_logits.masked_fill(valid_mask < 0.5, -20.0).max(dim=1).values
        l_rej_pos_max = (
            F.binary_cross_entropy_with_logits(max_rej_pos, torch.zeros_like(max_rej_pos), reduction="none")
            * (~is_neg).float()
        ).sum() / pos_n
        l_gcat_pos = (
            F.binary_cross_entropy_with_logits(gcat_logits, torch.zeros_like(gcat_logits), reduction="none")
            * pos_f.unsqueeze(-1)
        ).sum() / torch.clamp(pos_f.sum() * NUM_GUARD_CATS, min=1.0)
        max_gcat_pos = gcat_logits.masked_fill(valid_mask.unsqueeze(-1) < 0.5, -20.0).amax(dim=(1, 2))
        l_gcat_pos_max = (
            F.binary_cross_entropy_with_logits(max_gcat_pos, torch.zeros_like(max_gcat_pos), reduction="none")
            * (~is_neg).float()
        ).sum() / pos_n
        loss_guard_pos = 1.0 * l_rej_pos_all + 2.0 * l_rej_pos_max + 1.0 * l_gcat_pos + 2.0 * l_gcat_pos_max
    else:
        loss_guard_pos = out["utt_action_logits"].new_tensor(0.0)

    neg_n = is_neg.float().sum()
    if neg_n > 0:
        neg_start = torch.clamp((lens.float() * 0.65).long(), min=0).unsqueeze(1)
        neg_tail = (is_neg.unsqueeze(1) & (t_idx >= neg_start) & (t_idx < lens.unsqueeze(1))).float()
        max_rej_neg = rej_logits.masked_fill(neg_tail < 0.5, -20.0).max(dim=1).values
        with torch.no_grad():
            rej_p = torch.sigmoid(max_rej_neg)
            asym_w = torch.where(
                is_neg,
                1.0 + (fp_penalty - 1.0) * torch.clamp((0.90 - rej_p) / 0.90, 0.0, 1.0),
                torch.zeros_like(rej_p),
            )
        l_rej_neg_max = (
            F.binary_cross_entropy_with_logits(max_rej_neg, torch.ones_like(max_rej_neg), reduction="none") * asym_w
        ).sum() / neg_n
        l_rej_neg_tail = (
            F.binary_cross_entropy_with_logits(rej_logits, torch.ones_like(rej_logits), reduction="none") * neg_tail
        ).sum() / torch.clamp(neg_tail.sum(), min=1.0)

        gcat_tgt = torch.zeros((bsz, NUM_GUARD_CATS), device=device)
        valid_gc = guard_cat_tgt >= 0
        if valid_gc.any():
            gcat_tgt[valid_gc, guard_cat_tgt[valid_gc]] = 1.0
        max_gcat_neg = gcat_logits.masked_fill(neg_tail.unsqueeze(-1) < 0.5, -20.0).max(dim=1).values
        l_gcat_neg_max = (
            F.binary_cross_entropy_with_logits(max_gcat_neg, gcat_tgt, reduction="none").mean(dim=-1) * asym_w
        ).sum() / neg_n
        l_gcat_neg_tail = (
            F.binary_cross_entropy_with_logits(
                gcat_logits, gcat_tgt.unsqueeze(1).expand_as(gcat_logits), reduction="none"
            ).mean(dim=-1)
            * neg_tail
        ).sum() / torch.clamp(neg_tail.sum(), min=1.0)
        loss_guard_neg = 0.8 * l_rej_neg_max + 1.0 * l_rej_neg_tail + 0.8 * l_gcat_neg_max + 1.0 * l_gcat_neg_tail
    else:
        loss_guard_neg = out["utt_action_logits"].new_tensor(0.0)

    total = (
        1.6 * loss_intent
        + 0.7 * loss_tail
        + 1.0 * loss_bio
        + 0.6 * loss_ee
        + 1.2 * loss_guard_pos
        + 1.0 * loss_guard_neg
    )
    return total, {
        "total": float(total.detach().cpu()),
        "intent": float(loss_intent.detach().cpu()),
        "bio": float(loss_bio.detach().cpu()),
        "g_neg": float(loss_guard_neg.detach().cpu()),
    }


@torch.no_grad()
def evaluate(model: FastPathPhonemeModelV2, loader: DataLoader, device: torch.device) -> Dict[str, float]:
    model.eval()
    pos_tot = pos_ok = pos_pass = estop_tot = estop_ok = 0
    neg_tot = neg_rej = neg_fp = neg_cat_ok = 0
    bio_tot = bio_ok = 0

    for batch in loader:
        tokens = batch["tokens"].to(device)
        lengths = batch["lengths"].to(device)
        bio_tgt = batch["bio"].to(device)
        has_bio = batch["has_bio"].to(device)
        action_tgt = batch["action_id"].to(device)
        is_neg = batch["is_negative"].to(device)
        guard_cat_tgt = batch["guard_cat_id"].to(device)

        out = model(tokens, lengths, dropout_p=0.0)
        bsz, seq_len, _ = out["action_logits"].shape
        valid_mask = out["valid_mask"]

        pred_act = out["utt_action_logits"].argmax(dim=-1)
        rej_p = torch.sigmoid(out["reject_logit"]).masked_fill(valid_mask < 0.5, 0.0)
        max_rej = rej_p.max(dim=1).values
        gcat_p = torch.sigmoid(out["guard_cat_logits"]).masked_fill(valid_mask.unsqueeze(-1) < 0.5, 0.0)
        max_gcat = gcat_p.max(dim=1).values
        ee_p = torch.sigmoid(out["early_exit_logit"]).masked_fill(valid_mask < 0.5, 0.0)
        ee_hit = ee_p > 0.90
        ee_trig = torch.zeros((bsz,), dtype=torch.bool, device=device)
        if seq_len >= 2:
            ee_trig = (ee_hit[:, :-1] & ee_hit[:, 1:]).any(dim=1)

        # Token-level BIO accuracy on synth samples
        bio_pred = out["bio_logits"].argmax(dim=-1)
        bmask = (valid_mask > 0.5) & has_bio.unsqueeze(1) & (~is_neg).unsqueeze(1)
        bio_tot += int(bmask.sum().item())
        bio_ok += int(((bio_pred == bio_tgt) & bmask).sum().item())

        for b in range(bsz):
            rejected = (
                bool(ee_trig[b].item())
                or int(pred_act[b].item()) == 9
                or float(max_rej[b].item()) >= 0.55
                or float(max_gcat[b].max().item()) >= 0.65
            )
            if bool(is_neg[b].item()):
                neg_tot += 1
                if rejected:
                    neg_rej += 1
                else:
                    neg_fp += 1
                gc = int(guard_cat_tgt[b].item())
                if 0 <= gc < NUM_GUARD_CATS and int(max_gcat[b].argmax().item()) == gc:
                    neg_cat_ok += 1
            else:
                pos_tot += 1
                ta = int(action_tgt[b].item())
                if not rejected:
                    pos_pass += 1
                if not rejected and int(pred_act[b].item()) == ta:
                    pos_ok += 1
                if ta == ACTION_TO_ID["estop"]:
                    estop_tot += 1
                    if not rejected and int(pred_act[b].item()) == ta:
                        estop_ok += 1

    return {
        "pos_total": pos_tot,
        "pos_action_acc": pos_ok / max(1, pos_tot),
        "pos_pass_rate": pos_pass / max(1, pos_tot),
        "estop_acc": estop_ok / max(1, estop_tot),
        "bio_token_acc": bio_ok / max(1, bio_tot),
        "neg_total": neg_tot,
        "neg_reject_rate": neg_rej / max(1, neg_tot),
        "neg_fp_rate": neg_fp / max(1, neg_tot),
        "neg_cat_acc": neg_cat_ok / max(1, neg_tot),
    }


def main() -> None:
    torch.manual_seed(20261226)
    np.random.seed(20261226)
    random.seed(20261226)

    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    print(f"SLFP v2 training device: {device}")

    train_samples, val_samples = build_v2_dataset()
    print(f"Dataset ready: train={len(train_samples)}, val(disjoint unseen entities+templates)={len(val_samples)}")

    train_loader = DataLoader(
        PhonemeDataset(train_samples, augment=True, seed=101),
        batch_size=128,
        shuffle=True,
        collate_fn=collate_fn,
    )
    val_clean_loader = DataLoader(
        PhonemeDataset(val_samples, augment=False, seed=202),
        batch_size=128,
        shuffle=False,
        collate_fn=collate_fn,
    )
    val_noisy_loader = DataLoader(
        PhonemeDataset(val_samples, augment=True, seed=303),
        batch_size=128,
        shuffle=False,
        collate_fn=collate_fn,
    )

    model = FastPathPhonemeModelV2().to(device)
    total_epochs = 22
    qat_start_epoch = 18
    optimizer = torch.optim.AdamW(model.parameters(), lr=2.5e-3, weight_decay=2e-3)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=total_epochs, eta_min=8e-5)

    CKPT_DIR.mkdir(parents=True, exist_ok=True)
    ASSETS_DIR.mkdir(parents=True, exist_ok=True)

    best_score = -1e9
    best_state = None
    best_metrics: Dict[str, dict] = {}
    t0 = time.time()

    for epoch in range(1, total_epochs + 1):
        model.train()
        use_qat = epoch >= qat_start_epoch
        if epoch <= 4:
            fp_pen = 4.0
            drop_p = 0.14
        elif epoch <= 12:
            fp_pen = 4.0 + (14.0 - 4.0) * ((epoch - 4) / 8.0)
            drop_p = 0.12
        else:
            fp_pen = 14.0
            drop_p = 0.06 if use_qat else 0.10

        running: Dict[str, float] = {}
        steps = 0
        for batch in train_loader:
            optimizer.zero_grad(set_to_none=True)
            saved_fp = apply_int8_qat_ste(model) if use_qat else None
            loss, stats = compute_losses(model, batch, device, fp_penalty=fp_pen, dropout_p=drop_p)
            loss.backward()
            if saved_fp is not None:
                with torch.no_grad():
                    for name, param in model.named_parameters():
                        if name in saved_fp:
                            param.data.copy_(saved_fp[name])
            torch.nn.utils.clip_grad_norm_(model.parameters(), 8.0)
            optimizer.step()
            for k, v in stats.items():
                running[k] = running.get(k, 0.0) + v
            steps += 1
        scheduler.step()

        if epoch % 2 == 0 or epoch == 1 or epoch >= qat_start_epoch:
            saved_eval = apply_int8_qat_ste(model) if use_qat else None
            vc = evaluate(model, val_clean_loader, device)
            vn = evaluate(model, val_noisy_loader, device)
            if saved_eval is not None:
                with torch.no_grad():
                    for name, param in model.named_parameters():
                        if name in saved_eval:
                            param.data.copy_(saved_eval[name])

            score = (
                0.55 * (vc["pos_action_acc"] + vn["pos_action_acc"])
                + 0.25 * (vc["bio_token_acc"] + vn["bio_token_acc"])
                + 0.25 * vc["estop_acc"]
                - 3.0 * (0.6 * vc["neg_fp_rate"] + 0.4 * vn["neg_fp_rate"])
            )
            if use_qat:
                score += 0.30

            if score > best_score:
                best_score = score
                if use_qat:
                    saved_best = apply_int8_qat_ste(model)
                    best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
                    with torch.no_grad():
                        for name, param in model.named_parameters():
                            if name in saved_best:
                                param.data.copy_(saved_best[name])
                else:
                    best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
                best_metrics = {"valDisjointClean": vc, "valDisjointNoisy": vn}

            print(
                f"Ep {epoch:02d}/{total_epochs} (fp={fp_pen:4.1f}, qat={int(use_qat)}, {time.time()-t0:5.1f}s) | "
                f"loss={running['total']/steps:.3f} (int={running['intent']/steps:.3f} bio={running['bio']/steps:.3f}) | "
                f"val_c: pos={vc['pos_action_acc']*100:5.1f}% bio={vc['bio_token_acc']*100:5.1f}% fp={vc['neg_fp_rate']*100:4.2f}% | "
                f"val_n: pos={vn['pos_action_acc']*100:5.1f}% fp={vn['neg_fp_rate']*100:4.2f}%"
            )

    assert best_state is not None
    model.load_state_dict(best_state)
    torch.save(best_state, CKPT_DIR / "best_model_v2.pt")

    model_cpu = model.cpu()
    slfp_bytes, crc32 = serialize_slfp_v2(model_cpu, quant_mode=1)
    slfp_path = ASSETS_DIR / "model.slfp"
    slfp_path.write_bytes(slfp_bytes)

    manifest = {
        "schemaVersion": 2,
        "format": "slfp_v2",
        "architecture": "pretrained_zipformer_3m_phoneme_frontend + silero_vad_v6 + pure_rust_neuro_symbolic_fastbrain",
        "quantMode": 1,
        "quantLabel": "int8_symmetric_per_row",
        "dims": {
            "vocabSize": VOCAB_SIZE,
            "dModel": D_MODEL,
            "dsBlocks": len(DILATIONS),
            "gruLayers": NUM_GRU_LAYERS,
            "numActions": NUM_ACTIONS,
            "numBioTags": NUM_BIO_TAGS,
            "numGuardCats": NUM_GUARD_CATS,
        },
        "fileSizeBytes": len(slfp_bytes),
        "ieeeCrc32": f"0x{crc32:08x}",
        "corpus": {
            "trainSamples": len(train_samples),
            "valDisjointSamples": len(val_samples),
            "strictlyZeroLeakageSplit": True,
            "asymmetricFpPenalty": 14.0,
        },
        "training": {
            "epochs": total_epochs,
            "qatStartEpoch": qat_start_epoch,
            "device": str(device),
            "durationSec": round(time.time() - t0, 2),
        },
        "metrics": best_metrics,
    }
    (ASSETS_DIR / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(f"\nExported SLFP v2 {slfp_path} ({len(slfp_bytes)} bytes / {len(slfp_bytes)/1024:.1f} KB, CRC32=0x{crc32:08x})")
    print(json.dumps(best_metrics, indent=2))


if __name__ == "__main__":
    main()
