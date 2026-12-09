import fs from "node:fs";
import path from "node:path";
import {
  pcm24kDurationMs,
  wakeAckCacheKey,
  wakeAckPhrases,
  type WakeAckVoiceKey,
} from "./catalog.js";

const MANIFEST_VERSION = 1;
const MAX_CACHED_VOICES = 12;
const MIN_CLIP_BYTES = 110 * 48;
const MAX_CLIP_BYTES = 1_400 * 48;

export interface WakeAckCachedClip {
  readonly index: number;
  readonly phrase: string;
  readonly pcm: Uint8Array;
  readonly durationMs: number;
}

interface ManifestClipRecord {
  readonly index: number;
  readonly phrase: string;
  readonly file: string;
  readonly byteLength: number;
  readonly durationMs: number;
}

interface WakeAckManifest {
  readonly version: number;
  readonly key: WakeAckVoiceKey;
  readonly updatedAtMs: number;
  readonly clips: ManifestClipRecord[];
}

function isValidPcmBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= MIN_CLIP_BYTES &&
    bytes.byteLength <= MAX_CLIP_BYTES &&
    (bytes.byteLength & 1) === 0
  );
}

/**
 * Persistent + in-memory cache for per-voice short wake acknowledgement PCM clips.
 * Hot-path lookups (`pickNextClip`) read strictly from memory so wake responses
 * never block on disk I/O.
 */
export class WakeAckStore {
  private readonly memory = new Map<string, Map<number, WakeAckCachedClip>>();
  private readonly loadedKeys = new Set<string>();
  private readonly lastPickedIndex = new Map<string, number>();

  constructor(
    private readonly baseDir?: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  preload(key: WakeAckVoiceKey): number {
    const hash = wakeAckCacheKey(key);
    if (this.loadedKeys.has(hash)) {
      return this.memory.get(hash)?.size ?? 0;
    }
    this.loadedKeys.add(hash);
    if (!this.baseDir) return this.memory.get(hash)?.size ?? 0;

    const dir = path.join(this.baseDir, hash);
    const manifestPath = path.join(dir, "manifest.json");
    let manifest: WakeAckManifest;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<WakeAckManifest>;
      if (parsed.version !== MANIFEST_VERSION || !Array.isArray(parsed.clips)) {
        return 0;
      }
      manifest = parsed as WakeAckManifest;
    } catch {
      return 0;
    }

    const expectedPhrases = wakeAckPhrases(key.language);
    const clips = this.memory.get(hash) ?? new Map<number, WakeAckCachedClip>();
    for (const record of manifest.clips) {
      if (
        typeof record.index !== "number" ||
        record.index < 0 ||
        record.index >= expectedPhrases.length ||
        record.phrase !== expectedPhrases[record.index] ||
        typeof record.file !== "string"
      ) {
        continue;
      }
      const clipPath = path.join(dir, path.basename(record.file));
      try {
        const bytes = fs.readFileSync(clipPath);
        const pcm = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (!isValidPcmBytes(pcm)) continue;
        clips.set(record.index, {
          index: record.index,
          phrase: record.phrase,
          pcm,
          durationMs: pcm24kDurationMs(pcm),
        });
      } catch {
        // Ignore missing or corrupt individual clip; synthesizer will refill it.
      }
    }
    if (clips.size > 0) {
      this.memory.set(hash, clips);
    }
    return clips.size;
  }

  missingPhraseIndices(key: WakeAckVoiceKey): number[] {
    this.preload(key);
    const hash = wakeAckCacheKey(key);
    const existing = this.memory.get(hash);
    const phrases = wakeAckPhrases(key.language);
    const missing: number[] = [];
    for (let i = 0; i < phrases.length; i++) {
      if (!existing?.has(i)) missing.push(i);
    }
    return missing;
  }

  hasAnyClip(key: WakeAckVoiceKey): boolean {
    this.preload(key);
    return (this.memory.get(wakeAckCacheKey(key))?.size ?? 0) > 0;
  }

  hasCompleteSet(key: WakeAckVoiceKey): boolean {
    return this.missingPhraseIndices(key).length === 0;
  }

  pickNextClip(key: WakeAckVoiceKey, random: () => number = Math.random): WakeAckCachedClip | undefined {
    const hash = wakeAckCacheKey(key);
    const clips = this.memory.get(hash);
    if (!clips || clips.size === 0) return undefined;
    const available = [...clips.values()].sort((a, b) => a.index - b.index);
    if (available.length === 1) {
      const only = available[0]!;
      this.lastPickedIndex.set(hash, only.index);
      return only;
    }
    const previous = this.lastPickedIndex.get(hash);
    const candidates = previous === undefined
      ? available
      : available.filter((clip) => clip.index !== previous);
    const pool = candidates.length > 0 ? candidates : available;
    const rawIdx = Math.floor(Math.max(0, Math.min(0.999999, random())) * pool.length);
    const chosen = pool[rawIdx] ?? pool[0]!;
    this.lastPickedIndex.set(hash, chosen.index);
    return chosen;
  }

  saveClip(key: WakeAckVoiceKey, index: number, phrase: string, pcm: Uint8Array): boolean {
    if (!isValidPcmBytes(pcm)) return false;
    const hash = wakeAckCacheKey(key);
    const clip: WakeAckCachedClip = {
      index,
      phrase,
      pcm: pcm.slice(),
      durationMs: pcm24kDurationMs(pcm),
    };
    let map = this.memory.get(hash);
    if (!map) {
      map = new Map();
      this.memory.set(hash, map);
    }
    map.set(index, clip);
    this.loadedKeys.add(hash);

    if (!this.baseDir) return true;
    try {
      const dir = path.join(this.baseDir, hash);
      fs.mkdirSync(dir, { recursive: true });
      const file = `clip-${index}.pcm`;
      const clipPath = path.join(dir, file);
      const tmpClip = `${clipPath}.tmp`;
      fs.writeFileSync(tmpClip, clip.pcm);
      fs.renameSync(tmpClip, clipPath);

      const manifest: WakeAckManifest = {
        version: MANIFEST_VERSION,
        key,
        updatedAtMs: this.now(),
        clips: [...map.values()]
          .sort((a, b) => a.index - b.index)
          .map((item) => ({
            index: item.index,
            phrase: item.phrase,
            file: `clip-${item.index}.pcm`,
            byteLength: item.pcm.byteLength,
            durationMs: item.durationMs,
          })),
      };
      const manifestPath = path.join(dir, "manifest.json");
      const tmpManifest = `${manifestPath}.tmp`;
      fs.writeFileSync(tmpManifest, JSON.stringify(manifest, null, 2), "utf8");
      fs.renameSync(tmpManifest, manifestPath);
      this.pruneLru(hash);
    } catch (error) {
      console.warn("Wake ack cache write failed", {
        stage: "wake_ack.cache.write",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  private pruneLru(keepHash: string): void {
    if (!this.baseDir) return;
    try {
      const entries = fs.readdirSync(this.baseDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory());
      if (entries.length <= MAX_CACHED_VOICES) return;
      const ranked = entries.map((entry) => {
        const dir = path.join(this.baseDir!, entry.name);
        let updatedAtMs = 0;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as {
            updatedAtMs?: unknown;
          };
          if (typeof parsed.updatedAtMs === "number") updatedAtMs = parsed.updatedAtMs;
        } catch {
          try {
            updatedAtMs = fs.statSync(dir).mtimeMs;
          } catch {
            updatedAtMs = 0;
          }
        }
        return { name: entry.name, dir, updatedAtMs };
      });
      ranked.sort((a, b) => a.updatedAtMs - b.updatedAtMs);
      let remaining = ranked.length;
      for (const item of ranked) {
        if (remaining <= MAX_CACHED_VOICES) break;
        if (item.name === keepHash) continue;
        try {
          fs.rmSync(item.dir, { recursive: true, force: true });
          this.memory.delete(item.name);
          this.loadedKeys.delete(item.name);
          this.lastPickedIndex.delete(item.name);
          remaining -= 1;
        } catch {
          // Best-effort LRU eviction.
        }
      }
    } catch {
      // Ignore directory listing errors during cleanup.
    }
  }
}
