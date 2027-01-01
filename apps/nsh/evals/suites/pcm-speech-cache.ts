import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_EVAL_AUDIO_CACHE_DIR =
  process.platform === "win32"
    ? path.join(os.tmpdir(), "super-looi-eval-audio-cache")
    : "/tmp/super-looi-eval-audio-cache";

export interface PcmSynthesisResult {
  readonly pcm16k: Buffer;
  readonly sampleRate: 16000;
  readonly durationMs: number;
  readonly cachePath: string;
  readonly cached: boolean;
  readonly voice: string;
}

export interface PcmSynthesisOptions {
  readonly cacheDir?: string;
  readonly voice?: string;
  readonly rateWpm?: number;
}

export function defaultSayVoice(language: "zh-CN" | "en-US"): string {
  return language === "en-US" ? "Samantha" : "Tingting";
}

/**
 * Synthesizes clear 16kHz 16-bit signed little-endian mono PCM for a spoken utterance
 * and caches the result outside the repository under `/tmp/super-looi-eval-audio-cache/`.
 */
export function synthesizeUtterancePcm16k(
  text: string,
  language: "zh-CN" | "en-US" = "zh-CN",
  options: PcmSynthesisOptions = {},
): PcmSynthesisResult {
  const clean = text.trim();
  if (!clean) {
    throw Object.assign(new Error("Cannot synthesize empty utterance"), {
      stage: "eval.audio.synth",
      code: "ERR_EMPTY_UTTERANCE",
    });
  }
  const voice = options.voice ?? defaultSayVoice(language);
  const rateWpm = options.rateWpm ?? (language === "en-US" ? 175 : 195);
  const cacheDir =
    options.cacheDir ??
    process.env.LOOI_EVAL_AUDIO_CACHE_DIR?.trim() ??
    DEFAULT_EVAL_AUDIO_CACHE_DIR;

  fs.mkdirSync(cacheDir, { recursive: true });
  const hash = createHash("sha256")
    .update(`v1|${language}|${voice}|${rateWpm}|${clean}`)
    .digest("hex")
    .slice(0, 20);
  const cachePath = path.join(cacheDir, `${language}_${hash}.pcm`);

  if (fs.existsSync(cachePath)) {
    const pcm16k = fs.readFileSync(cachePath);
    if (pcm16k.byteLength >= 640) {
      return {
        pcm16k,
        sampleRate: 16000,
        durationMs: Math.round(pcm16k.byteLength / 32),
        cachePath,
        cached: true,
        voice,
      };
    }
  }

  const tmpBase = path.join(cacheDir, `.tmp_${process.pid}_${hash}_${Date.now()}`);
  const aiffPath = `${tmpBase}.aiff`;
  const tmpPcmPath = `${tmpBase}.pcm`;

  try {
    const sayRes = spawnSync(
      "say",
      ["-v", voice, "-r", String(rateWpm), "-o", aiffPath, clean],
      { encoding: "utf8", stdio: "pipe" },
    );
    if (sayRes.status !== 0 || !fs.existsSync(aiffPath)) {
      throw Object.assign(
        new Error(
          `macOS say synthesis failed (voice=${voice}): ${(sayRes.stderr || sayRes.stdout || "").trim().slice(0, 240)}`,
        ),
        { stage: "eval.audio.say", code: "ERR_AUDIO_SYNTH_FAILED" },
      );
    }

    const ffRes = spawnSync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-i", aiffPath, "-ar", "16000", "-ac", "1", "-f", "s16le", tmpPcmPath],
      { encoding: "utf8", stdio: "pipe" },
    );
    if (ffRes.status !== 0 || !fs.existsSync(tmpPcmPath)) {
      throw Object.assign(
        new Error(
          `ffmpeg 16kHz PCM conversion failed: ${(ffRes.stderr || ffRes.stdout || "").trim().slice(0, 240)}`,
        ),
        { stage: "eval.audio.ffmpeg", code: "ERR_AUDIO_CONVERT_FAILED" },
      );
    }

    const pcm16k = fs.readFileSync(tmpPcmPath);
    if (pcm16k.byteLength < 640) {
      throw Object.assign(new Error(`Synthesized PCM too short (${pcm16k.byteLength} bytes)`), {
        stage: "eval.audio.verify",
        code: "ERR_AUDIO_TOO_SHORT",
      });
    }

    fs.renameSync(tmpPcmPath, cachePath);
    return {
      pcm16k,
      sampleRate: 16000,
      durationMs: Math.round(pcm16k.byteLength / 32),
      cachePath,
      cached: false,
      voice,
    };
  } finally {
    try {
      if (fs.existsSync(aiffPath)) fs.unlinkSync(aiffPath);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tmpPcmPath)) fs.unlinkSync(tmpPcmPath);
    } catch {
      // ignore
    }
  }
}

/**
 * Evaluates whether Doubao ASR heard the critical tokens of the original utterance
 * using normalized character/token overlap + key digit/keyword matching.
 */
export function evaluateAsrHit(
  originalUtterance: string,
  asrTranscript: string,
  requiredSlotPatterns?: readonly string[],
): { readonly hitOk: boolean; readonly overlapRatio: number; readonly detail: string } {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[\s，。！？、,.!?;:：；"'“”‘’()（）\[\]【】—\-]/g, "")
      .trim();
  const origNorm = norm(originalUtterance);
  const asrNorm = norm(asrTranscript);
  if (!asrNorm) {
    return { hitOk: false, overlapRatio: 0, detail: "Empty ASR transcript" };
  }

  // Check digit fidelity (times, room numbers, PR numbers, amounts)
  const origDigits = originalUtterance.match(/\d+/g) ?? [];
  const missingDigits = origDigits.filter((d) => !asrTranscript.includes(d));

  // Character bigram / token overlap
  const chars = [...origNorm];
  let matchedChars = 0;
  for (const ch of chars) {
    if (asrNorm.includes(ch)) matchedChars += 1;
  }
  const overlapRatio = chars.length > 0 ? Number((matchedChars / chars.length).toFixed(3)) : 1;

  // Optional required slot pattern match against ASR text
  let slotMatched = 0;
  const patterns = requiredSlotPatterns ?? [];
  for (const pat of patterns) {
    try {
      if (new RegExp(pat, "i").test(asrTranscript)) slotMatched += 1;
    } catch {
      // ignore invalid regex
    }
  }
  const slotRatio = patterns.length > 0 ? slotMatched / patterns.length : 1;

  const hitOk = overlapRatio >= 0.6 && (patterns.length === 0 || slotRatio >= 0.5);
  return {
    hitOk,
    overlapRatio,
    detail: `overlap=${(overlapRatio * 100).toFixed(0)}% slots=${slotMatched}/${patterns.length}${missingDigits.length ? ` missingDigits=[${missingDigits.join(",")}]` : ""} asr="${asrTranscript.slice(0, 80)}"`,
  };
}
