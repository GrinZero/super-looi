export const LOCAL_TTS_SAMPLE_RATE = 24_000;
export const LOCAL_TTS_CHUNK_MS = 200;
export const LOCAL_TTS_CHUNK_BYTES = (LOCAL_TTS_SAMPLE_RATE * LOCAL_TTS_CHUNK_MS * 2) / 1000; // 9,600 bytes
export const LOCAL_TTS_HIGH_WATER_MS = 3_600;
export const LOCAL_TTS_PREFS_STORAGE_KEY = "local-tts-preferences-v1";
export const LOCAL_TTS_STUDENT_TOKEN_SECRET_KEY = "local_tts";
const DEFAULT_POLL_INTERVAL_MS = 60;
const MAX_FULL_QUEUE_RETRIES = 40;
const MAX_DRAIN_WAIT_MS = 30_000;

export type LocalTtsPackId = "zh-vits-theresa" | "supertonic-3-int8" | "looi-vits-zh";
export type LocalTtsLanguageCode = "zh" | "en" | "de" | "fr" | "ja" | "it" | "ko";
export type LocalTtsVoiceGender = "female" | "male" | "custom";

export interface LocalTtsFailure {
  readonly stage: string;
  readonly code: string;
  readonly reason: string;
}

/** Matches `nsh-macros` `#[derive(JsObject)]` generated types where `Option<T>` emits `T | null | undefined`. */
export interface LocalTtsPackStatus {
  readonly id: string;
  readonly family: string;
  readonly installed: boolean;
  readonly complete: boolean;
  readonly missingFiles: string[];
  readonly bytesOnDisk: number;
  readonly manifestSid?: number | null;
  readonly manifestSampleRate?: number | null;
  readonly manifestName?: string | null;
  readonly manifestVersion?: string | null;
  readonly manifestLanguages?: readonly string[] | null;
  readonly manifestError?: string | null;
}

export interface LocalTtsDownloadStatus {
  readonly active: boolean;
  readonly packId: string;
  readonly stage: string;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly errorCode: string;
  readonly errorReason: string;
}

export interface LocalTtsOpResult {
  readonly ok: boolean;
  readonly failure?: LocalTtsFailure | null;
}

export interface LocalTtsModelStatus {
  readonly loaded: boolean;
  readonly packId: string;
  readonly family: string;
  readonly sampleRate: number;
  readonly numSpeakers: number;
  readonly speaking: boolean;
}

export interface LocalTtsLoadResult {
  readonly ok: boolean;
  readonly packId: string;
  readonly family: string;
  readonly sampleRate: number;
  readonly numSpeakers: number;
  readonly manifestSid?: number | null;
  readonly manifestSampleRate?: number | null;
  readonly failure?: LocalTtsFailure | null;
}

export interface LocalTtsSynthResult {
  readonly ok: boolean;
  readonly cancelled: boolean;
  readonly pcm24k: Uint8Array;
  readonly sampleRate: number;
  readonly nativeSampleRate: number;
  readonly durationMs: number;
  readonly synthMs: number;
  readonly rtf: number;
  readonly failure?: LocalTtsFailure | null;
}

export interface LocalTtsNativePort {
  supported(): boolean;
  storageDir(): string;
  listPacks(): LocalTtsPackStatus[];
  downloadStatus(): LocalTtsDownloadStatus;
  cancelDownload(): void;
  installPack(
    packId: string,
    url: string,
    expectedSha256?: string | null,
    bearerToken?: string | null,
  ): Promise<LocalTtsOpResult>;
  removePack(packId: string): Promise<LocalTtsOpResult>;
  modelStatus(): LocalTtsModelStatus;
  loadModel(packId: string): Promise<LocalTtsLoadResult>;
  unloadModel(): Promise<LocalTtsModelStatus>;
  cancel(): number;
  synthesize(
    text: string,
    sid: number,
    speed: number,
    lang?: string | null,
    numSteps?: number | null,
    silenceScale?: number | null,
  ): Promise<LocalTtsSynthResult>;
}

export interface LocalTtsAudioPort {
  start(capture: boolean): void;
  enqueue(pcm: Uint8Array, sampleRate: number): void;
  clearPlayback(): void;
  stop(): void;
  status(): {
    readonly state: string;
    readonly queuedPlaybackMs: number;
    readonly error: string;
  };
}

/** Plain key-value preference store (backed by NSH `Storage` on mobile, never `CredentialVault`). */
export interface LocalTtsStoragePort {
  get(key: string): string | null | undefined;
  set(key: string, value: string): void;
}

/** Secure key-value secret store (backed by `CredentialVault`) for private model repo Bearer tokens. */
export interface LocalTtsSecretPort {
  get(key: string): string | null | undefined;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface LocalTtsPackSpec {
  readonly id: LocalTtsPackId;
  readonly family: "vits" | "supertonic";
  readonly languages: readonly LocalTtsLanguageCode[];
  readonly downloadUrl?: string;
  readonly expectedSha256?: string;
  readonly approxBytes: number;
  readonly externalOnly?: boolean;
}

export const LOCAL_TTS_PACKS: readonly LocalTtsPackSpec[] = Object.freeze([
  {
    id: "zh-vits-theresa",
    family: "vits",
    languages: ["zh"],
    downloadUrl:
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-zh-hf-theresa.tar.bz2",
    expectedSha256: "f337638c49689e1d87135c4e224daa1aacc0109e784b1cf78eafb1b14a1d9e92",
    approxBytes: 120_596_617,
  },
  {
    id: "supertonic-3-int8",
    family: "supertonic",
    languages: ["en", "de", "fr", "ja", "it", "ko"],
    downloadUrl:
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2",
    expectedSha256: "82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427",
    approxBytes: 128_774_318,
  },
  {
    id: "looi-vits-zh",
    family: "vits",
    languages: ["zh", "en", "de", "fr", "ja", "it", "ko"],
    approxBytes: 0,
    externalOnly: true,
  },
]);

export interface LocalTtsLanguageSpec {
  readonly code: LocalTtsLanguageCode;
  readonly nativeLabel: string;
  readonly defaultPackId: LocalTtsPackId;
  readonly previewSample: string;
}

export const LOCAL_TTS_LANGUAGES: readonly LocalTtsLanguageSpec[] = Object.freeze([
  {
    code: "zh",
    nativeLabel: "中文",
    defaultPackId: "zh-vits-theresa",
    previewSample: "你好，我是露伊。本地语音引擎已准备就绪。",
  },
  {
    code: "en",
    nativeLabel: "English",
    defaultPackId: "supertonic-3-int8",
    previewSample: "Hello, I am LOOI. Local speech synthesis is ready.",
  },
  {
    code: "de",
    nativeLabel: "Deutsch",
    defaultPackId: "supertonic-3-int8",
    previewSample: "Hallo, ich bin LOOI. Die lokale Sprachausgabe ist bereit.",
  },
  {
    code: "fr",
    nativeLabel: "Français",
    defaultPackId: "supertonic-3-int8",
    previewSample: "Bonjour, je suis LOOI. La synthèse vocale locale est prête.",
  },
  {
    code: "ja",
    nativeLabel: "日本語",
    defaultPackId: "supertonic-3-int8",
    previewSample: "こんにちは、ルーイです。ローカル音声合成の準備ができました。",
  },
  {
    code: "it",
    nativeLabel: "Italiano",
    defaultPackId: "supertonic-3-int8",
    previewSample: "Ciao, sono LOOI. La sintesi vocale locale è pronta.",
  },
  {
    code: "ko",
    nativeLabel: "한국어",
    defaultPackId: "supertonic-3-int8",
    previewSample: "안녕하세요, 루이입니다. 로컬 음성 합성이 준비되었습니다.",
  },
]);

export interface LocalTtsVoicePreset {
  readonly id: string;
  readonly language: LocalTtsLanguageCode;
  readonly packId: LocalTtsPackId;
  readonly sid: number;
  readonly gender: LocalTtsVoiceGender;
  readonly label: string;
  readonly supertonicLang?: Exclude<LocalTtsLanguageCode, "zh">;
}

function createSupertonicVoices(
  language: Exclude<LocalTtsLanguageCode, "zh">,
): LocalTtsVoicePreset[] {
  return [
    {
      id: `${language}-f1`,
      language,
      packId: "supertonic-3-int8",
      sid: 0,
      gender: "female",
      label: "F1",
      supertonicLang: language,
    },
    {
      id: `${language}-f2`,
      language,
      packId: "supertonic-3-int8",
      sid: 1,
      gender: "female",
      label: "F2",
      supertonicLang: language,
    },
    {
      id: `${language}-m1`,
      language,
      packId: "supertonic-3-int8",
      sid: 5,
      gender: "male",
      label: "M1",
      supertonicLang: language,
    },
    {
      id: `${language}-m2`,
      language,
      packId: "supertonic-3-int8",
      sid: 6,
      gender: "male",
      label: "M2",
      supertonicLang: language,
    },
  ];
}

function createStudentVoice(
  language: LocalTtsLanguageCode,
): LocalTtsVoicePreset {
  return {
    id: `looi-${language}-student`,
    language,
    packId: "looi-vits-zh",
    sid: 0,
    gender: "custom",
    label: "LOOI Student (looi-vits-zh)",
  };
}

export const LOCAL_TTS_VOICES: readonly LocalTtsVoicePreset[] = Object.freeze([
  {
    id: "zh-f1",
    language: "zh",
    packId: "zh-vits-theresa",
    sid: 0,
    gender: "female",
    label: "Theresa #0 (F1)",
  },
  {
    id: "zh-f2",
    language: "zh",
    packId: "zh-vits-theresa",
    sid: 1,
    gender: "female",
    label: "Theresa #1 (F2)",
  },
  {
    id: "zh-m1",
    language: "zh",
    packId: "zh-vits-theresa",
    sid: 10,
    gender: "male",
    label: "Theresa #10 (M1)",
  },
  {
    id: "zh-m2",
    language: "zh",
    packId: "zh-vits-theresa",
    sid: 20,
    gender: "male",
    label: "Theresa #20 (M2)",
  },
  createStudentVoice("zh"),
  ...createSupertonicVoices("en"),
  createStudentVoice("en"),
  ...createSupertonicVoices("de"),
  createStudentVoice("de"),
  ...createSupertonicVoices("fr"),
  createStudentVoice("fr"),
  ...createSupertonicVoices("ja"),
  createStudentVoice("ja"),
  ...createSupertonicVoices("it"),
  createStudentVoice("it"),
  ...createSupertonicVoices("ko"),
  createStudentVoice("ko"),
]);

export function localTtsVoicesForLanguage(
  language: LocalTtsLanguageCode,
): readonly LocalTtsVoicePreset[] {
  return LOCAL_TTS_VOICES.filter((voice) => voice.language === language);
}

export function localTtsVoiceById(voiceId: string): LocalTtsVoicePreset | undefined {
  return LOCAL_TTS_VOICES.find((voice) => voice.id === voiceId);
}

export function localTtsPackById(packId: string): LocalTtsPackSpec | undefined {
  return LOCAL_TTS_PACKS.find((pack) => pack.id === packId);
}

export function localTtsPreviewSample(language: LocalTtsLanguageCode): string {
  return (
    LOCAL_TTS_LANGUAGES.find((entry) => entry.code === language)?.previewSample ??
    LOCAL_TTS_LANGUAGES[0]!.previewSample
  );
}

const DE_STOP_WORDS = new Set([
  "ich", "du", "er", "sie", "es", "wir", "ihr", "nicht", "und", "der", "die", "das", "den", "dem", "des",
  "ein", "eine", "einen", "einem", "einer", "ist", "sind", "war", "haben", "habe", "hat", "kann", "kannst",
  "können", "wird", "werden", "mit", "für", "auf", "aus", "bei", "nach", "von", "zu", "zum", "zur", "über",
  "unter", "aber", "oder", "wenn", "weil", "dass", "wie", "was", "wer", "wo", "warum", "hallo", "guten",
  "morgen", "abend", "tag", "danke", "bitte", "gerne", "gut", "sehr", "auch", "schon", "noch", "hier",
  "heute", "jetzt", "immer", "mehr", "alles", "nichts", "möchte", "würde", "tschüss", "ja", "nein",
]);
const FR_STOP_WORDS = new Set([
  "je", "tu", "il", "elle", "nous", "vous", "ils", "elles", "le", "la", "les", "un", "une", "des", "du",
  "de", "et", "ou", "mais", "donc", "avec", "pour", "dans", "sur", "sous", "par", "pas", "plus", "très",
  "bien", "oui", "non", "bonjour", "bonsoir", "salut", "merci", "beaucoup", "comment", "pourquoi", "quand",
  "où", "qui", "quoi", "est", "sont", "suis", "êtes", "sommes", "avoir", "être", "faire", "aller", "ça",
  "tout", "tous", "aussi", "ici", "aujourd", "hui",
]);
const IT_STOP_WORDS = new Set([
  "io", "tu", "lui", "lei", "noi", "voi", "loro", "il", "lo", "la", "gli", "le", "un", "uno", "una", "di",
  "del", "della", "dei", "delle", "da", "con", "su", "per", "tra", "fra", "che", "chi", "come", "dove",
  "quando", "perché", "non", "anche", "molto", "bene", "grazie", "prego", "ciao", "buongiorno", "buonasera",
  "sono", "sei", "siamo", "questo", "questa", "tutto", "tutti", "oggi", "domani", "qui", "sì", "cosa", "posso",
]);
const IT_ACCENT_WORDS = new Set(["è", "perché", "più", "così", "già", "può", "sì"]);
const EN_STOP_WORDS = new Set([
  "the", "and", "you", "your", "that", "this", "with", "for", "are", "was", "were", "have", "has", "had",
  "not", "but", "what", "when", "where", "why", "how", "who", "can", "could", "would", "should", "will",
  "from", "they", "them", "their", "there", "here", "about", "hello", "thanks", "thank", "please", "sorry",
  "okay", "yes", "sure", "today", "tomorrow", "good", "great", "help", "need", "want", "just", "very", "also", "now",
]);

/**
 * Lightweight, deterministic language detector for automatic local TTS pack/language routing.
 * Distinguishes CJK (zh/ja/ko) by Unicode script and Latin languages (de/fr/it/en) by diacritics and high-frequency function words.
 */
export function detectLocalTtsLanguage(
  rawText: string,
  fallback: LocalTtsLanguageCode = "zh",
): LocalTtsLanguageCode {
  const prose = rawText
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .trim();
  if (!prose) return fallback;

  const kanaCount = prose.match(/[\u3040-\u30ff]/g)?.length ?? 0;
  if (kanaCount >= 1) return "ja";

  const hangulCount = prose.match(/[\uac00-\ud7af\u1100-\u11ff]/g)?.length ?? 0;
  if (hangulCount >= 1) return "ko";

  const hanCount = prose.match(/[\u4e00-\u9fff]/g)?.length ?? 0;
  const latinLetters = prose.match(/[A-Za-z\u00c0-\u024f]/g)?.length ?? 0;
  if (hanCount > 0 && (latinLetters === 0 || hanCount * 2 >= latinLetters)) {
    return "zh";
  }

  if (latinLetters === 0) return fallback;

  const scores: Record<"de" | "fr" | "it" | "en", number> = { de: 0, fr: 0, it: 0, en: 0 };
  if (/ß/.test(prose)) scores.de += 5;
  scores.de += (prose.match(/[äöüÄÖÜ]/g)?.length ?? 0) * 2.5;
  scores.fr += (prose.match(/[çÇœŒæÆ]/g)?.length ?? 0) * 4;
  scores.fr += (prose.match(/[éèêëàâîïôùûÿÉÈÊËÀÂÎÏÔÙÛŸ]/g)?.length ?? 0) * 1.2;
  scores.fr += (prose.match(/(?:^|[^\p{L}])(?:c|j|l|d|qu|n|s|m|t)['’][a-z\u00c0-\u024f]+/giu)?.length ?? 0) * 2.5;

  const words = prose.toLowerCase().match(/[a-z\u00c0-\u024f]+/g) ?? [];
  for (const word of words) {
    if (DE_STOP_WORDS.has(word)) scores.de += 2;
    if (FR_STOP_WORDS.has(word)) scores.fr += 2;
    if (IT_STOP_WORDS.has(word)) scores.it += 2;
    if (IT_ACCENT_WORDS.has(word)) scores.it += 3;
    if (EN_STOP_WORDS.has(word)) scores.en += 2;
  }

  const ranked = (["de", "fr", "it", "en"] as const)
    .map((lang) => ({ lang, score: scores[lang] }))
    .sort((a, b) => b.score - a.score);

  if (ranked[0]!.score > 0) {
    // Break exact ties in favor of fallback if it's among the tied Latin languages.
    if (ranked[0]!.score === ranked[1]!.score) {
      if (fallback === ranked[0]!.lang || fallback === ranked[1]!.lang) return fallback;
    }
    return ranked[0]!.lang;
  }

  if (fallback === "de" || fallback === "fr" || fallback === "it" || fallback === "en") {
    return fallback;
  }
  return "en";
}

const ABBREVIATIONS = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)\.$/i;
const CLOSING_PUNCT = /[。！？；!?."”’')\]」』）】》»]/;
const NEXT_BOUNDARY = /[\s"”’')\]」』）】》»]/;

function avoidSurrogateSplit(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return index > 1 ? index - 1 : index + 1;
  }
  return index;
}

function splitOverlongClause(text: string, maxChars: number): string[] {
  const limit = Math.max(16, Number.isFinite(maxChars) ? Math.trunc(maxChars) : 140);
  const result: string[] = [];
  let remaining = text.trim();
  while (remaining.length > limit) {
    const window = remaining.slice(0, limit);
    let cut = -1;
    for (const marker of ["，", ",", "、", "：", ":", "—", " "]) {
      const idx = window.lastIndexOf(marker);
      if (idx >= Math.floor(limit * 0.45)) {
        cut = Math.max(cut, idx + 1);
      }
    }
    if (cut <= 0) cut = limit;
    cut = avoidSurrogateSplit(remaining, cut);
    const part = remaining.slice(0, cut).trim();
    if (part) result.push(part);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) result.push(remaining);
  return result;
}

/** Strip markdown formatting and split multilingual text into bounded speakable sentences. */
export function splitTtsSentences(raw: string, maxChars = 140): string[] {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$|[.,!?;:])/g, "$1$2");

  const sentences: string[] = [];
  const lines = cleaned.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/^\s*>\s?/, "")
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!line) continue;

    let start = 0;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      let isEnd = false;
      if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
        isEnd = true;
      } else if (ch === "!" || ch === "?" || ch === ";") {
        const next = line[i + 1];
        isEnd = !next || NEXT_BOUNDARY.test(next);
      } else if (ch === ".") {
        const prev = i > 0 ? line[i - 1]! : "";
        const next = line[i + 1];
        const betweenDigits = /\d/.test(prev) && Boolean(next && /\d/.test(next));
        const endsOrWhitespace = !next || NEXT_BOUNDARY.test(next);
        const candidate = line.slice(start, i + 1);
        if (!betweenDigits && endsOrWhitespace && !ABBREVIATIONS.test(candidate)) {
          isEnd = true;
        }
      }
      if (isEnd) {
        let end = i + 1;
        while (end < line.length) {
          if (CLOSING_PUNCT.test(line[end]!)) {
            end += 1;
          } else if (
            line[end] === " " &&
            end + 1 < line.length &&
            line[end + 1] === "»"
          ) {
            // French guillemet closing with preceding non-breaking or ASCII space: `« Bonjour ! »`
            end += 2;
          } else {
            break;
          }
        }
        const segment = line.slice(start, end).trim();
        if (segment && /[\p{L}\p{N}]/u.test(segment)) {
          sentences.push(...splitOverlongClause(segment, maxChars));
        }
        start = end;
        i = end - 1;
      }
    }
    const tail = line.slice(start).trim();
    if (tail && /[\p{L}\p{N}]/u.test(tail)) {
      sentences.push(...splitOverlongClause(tail, maxChars));
    }
  }
  return sentences;
}

export interface LocalTtsPreferences {
  readonly readRepliesAloud: boolean;
  readonly autoLanguage: boolean;
  readonly language: LocalTtsLanguageCode;
  readonly voiceId: string;
  readonly customZhSid: number | null;
  readonly speed: number;
  readonly studentPackUrl?: string;
}

export type LocalTtsPhase = "idle" | "loading" | "speaking" | "error";

export interface LocalTtsSnapshot {
  readonly supported: boolean;
  readonly ready: boolean;
  readonly storageDir: string;
  readonly phase: LocalTtsPhase;
  readonly speakingText: string;
  readonly preferences: LocalTtsPreferences;
  readonly packs: readonly LocalTtsPackStatus[];
  readonly download: LocalTtsDownloadStatus;
  readonly model: LocalTtsModelStatus;
  readonly studentPackHasToken?: boolean;
  readonly lastFirstChunkMs: number | null;
  readonly lastSynthMs: number | null;
  readonly lastRtf: number | null;
  readonly error: LocalTtsFailure | null;
}

export interface LocalTtsSpeakOptions {
  readonly voiceId?: string;
  readonly language?: LocalTtsLanguageCode;
  readonly speed?: number;
  readonly customZhSid?: number | null;
}

export interface LocalTtsSpeakResult {
  readonly completed: boolean;
  readonly cancelled: boolean;
  readonly sentencesSpoken: number;
  readonly firstChunkMs: number | null;
  readonly synthMs: number;
  readonly rtf: number | null;
  readonly failure?: LocalTtsFailure;
}

export interface LocalTtsRuntimeOptions {
  readonly host: LocalTtsNativePort;
  readonly audio: LocalTtsAudioPort;
  readonly storage?: LocalTtsStoragePort;
  readonly secretStore?: LocalTtsSecretPort;
  readonly onState?: (snapshot: LocalTtsSnapshot) => void;
  readonly beforeStartAudio?: () => void;
  readonly pollIntervalMs?: number;
  readonly highWaterMs?: number;
  readonly maxWaitMs?: number;
}

const DEFAULT_PREFERENCES: LocalTtsPreferences = Object.freeze({
  readRepliesAloud: false,
  autoLanguage: true,
  language: "zh",
  voiceId: "zh-f1",
  customZhSid: null,
  speed: 1.0,
});

function isLanguageCode(value: unknown): value is LocalTtsLanguageCode {
  return (
    typeof value === "string" &&
    LOCAL_TTS_LANGUAGES.some((entry) => entry.code === value)
  );
}

function clampSpeed(value: unknown, fallback = 1.0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(Math.min(2.0, Math.max(0.5, value)) * 100) / 100;
}

function clampZhSid(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(803, Math.max(0, Math.trunc(value)));
}

function loadPreferencesFromStorage(storage?: LocalTtsStoragePort): LocalTtsPreferences {
  if (!storage) return DEFAULT_PREFERENCES;
  try {
    const raw = storage.get(LOCAL_TTS_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<LocalTtsPreferences>;
    const language = isLanguageCode(parsed.language)
      ? parsed.language
      : DEFAULT_PREFERENCES.language;
    const voices = localTtsVoicesForLanguage(language);
    const voiceId =
      typeof parsed.voiceId === "string" &&
      voices.some((voice) => voice.id === parsed.voiceId)
        ? parsed.voiceId
        : (voices[0]?.id ?? DEFAULT_PREFERENCES.voiceId);
    return {
      readRepliesAloud: parsed.readRepliesAloud === true,
      autoLanguage: parsed.autoLanguage !== false,
      language,
      voiceId,
      customZhSid: clampZhSid(parsed.customZhSid),
      speed: clampSpeed(parsed.speed, DEFAULT_PREFERENCES.speed),
      ...(typeof parsed.studentPackUrl === "string" && parsed.studentPackUrl.trim()
        ? { studentPackUrl: parsed.studentPackUrl.trim() }
        : {}),
    };
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Coordinates on-device TTS pack management, single-model switching, and 24 kHz VoiceAudio playback. */
export class LocalTtsRuntime {
  private readonly host: LocalTtsNativePort;
  private readonly audio: LocalTtsAudioPort;
  private readonly storage?: LocalTtsStoragePort;
  private readonly secretStore?: LocalTtsSecretPort;
  private readonly onState?: (snapshot: LocalTtsSnapshot) => void;
  private readonly beforeStartAudio?: () => void;
  private readonly pollIntervalMs: number;
  private readonly highWaterMs: number;
  private readonly maxWaitMs: number;

  private preferences: LocalTtsPreferences;
  private phase: LocalTtsPhase = "idle";
  private speakingText = "";
  private packs: LocalTtsPackStatus[];
  private download: LocalTtsDownloadStatus;
  private model: LocalTtsModelStatus;
  private lastFirstChunkMs: number | null = null;
  private lastSynthMs: number | null = null;
  private lastRtf: number | null = null;
  private error: LocalTtsFailure | null = null;

  private generation = 0;
  private ownsAudio = false;
  private loadingPackId: string | null = null;
  private activeDownloadCalls = 0;
  private activeCascadedSynth = 0;
  private disposed = false;
  private downloadPollTimer?: ReturnType<typeof setInterval>;
  private cascadedSynthQueue: Promise<unknown> = Promise.resolve();
  private lastAutoLatinLang: {
    readonly lang: "de" | "fr" | "it" | "en";
    readonly ts: number;
  } | null = null;

  constructor(options: LocalTtsRuntimeOptions) {
    this.host = options.host;
    this.audio = options.audio;
    this.storage = options.storage;
    this.secretStore = options.secretStore;
    this.onState = options.onState;
    this.beforeStartAudio = options.beforeStartAudio;
    this.pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.highWaterMs = Math.max(400, options.highWaterMs ?? LOCAL_TTS_HIGH_WATER_MS);
    this.maxWaitMs = Math.max(50, options.maxWaitMs ?? MAX_DRAIN_WAIT_MS);

    this.preferences = loadPreferencesFromStorage(this.storage);
    this.packs = this.host.listPacks();
    this.download = this.host.downloadStatus();
    this.model = this.host.modelStatus();
  }

  snapshot(): LocalTtsSnapshot {
    return {
      supported: this.host.supported(),
      ready: this.isReadyForSynthesis(),
      storageDir: this.host.storageDir(),
      phase: this.phase,
      speakingText: this.speakingText,
      preferences: { ...this.preferences },
      packs: this.packs.map((pack) => ({
        ...pack,
        missingFiles: [...pack.missingFiles],
      })),
      download: { ...this.download },
      model: { ...this.model },
      studentPackHasToken: Boolean(this.storedStudentToken(this.preferences.studentPackUrl)),
      lastFirstChunkMs: this.lastFirstChunkMs,
      lastSynthMs: this.lastSynthMs,
      lastRtf: this.lastRtf,
      error: this.error ? { ...this.error } : null,
    };
  }

  refresh(): LocalTtsSnapshot {
    this.packs = this.host.listPacks();
    this.download = this.host.downloadStatus();
    this.model = this.host.modelStatus();
    this.emit();
    return this.snapshot();
  }

  configure(patch: Partial<LocalTtsPreferences>): LocalTtsSnapshot {
    let language = this.preferences.language;
    if (patch.language !== undefined && isLanguageCode(patch.language)) {
      language = patch.language;
    }
    let voiceId = this.preferences.voiceId;
    if (patch.voiceId !== undefined) {
      const matched = localTtsVoiceById(patch.voiceId);
      if (matched) {
        language = matched.language;
        voiceId = matched.id;
      }
    }
    const voices = localTtsVoicesForLanguage(language);
    if (!voices.some((v) => v.id === voiceId)) {
      voiceId = voices[0]?.id ?? DEFAULT_PREFERENCES.voiceId;
    }
    this.preferences = {
      readRepliesAloud:
        patch.readRepliesAloud !== undefined
          ? Boolean(patch.readRepliesAloud)
          : this.preferences.readRepliesAloud,
      autoLanguage:
        patch.autoLanguage !== undefined
          ? Boolean(patch.autoLanguage)
          : this.preferences.autoLanguage,
      language,
      voiceId,
      customZhSid:
        patch.customZhSid !== undefined
          ? clampZhSid(patch.customZhSid)
          : this.preferences.customZhSid,
      speed:
        patch.speed !== undefined
          ? clampSpeed(patch.speed, this.preferences.speed)
          : this.preferences.speed,
      ...(patch.studentPackUrl !== undefined
        ? patch.studentPackUrl.trim()
          ? { studentPackUrl: patch.studentPackUrl.trim() }
          : {}
        : this.preferences.studentPackUrl
          ? { studentPackUrl: this.preferences.studentPackUrl }
          : {}),
    };
    this.storage?.set(LOCAL_TTS_PREFS_STORAGE_KEY, JSON.stringify(this.preferences));
    this.emit();
    return this.snapshot();
  }

  private storedStudentToken(url?: string): string | undefined {
    if (!url) return undefined;
    try {
      const value = this.secretStore?.get(LOCAL_TTS_STUDENT_TOKEN_SECRET_KEY);
      if (!value) return undefined;
      const { origin, token } = JSON.parse(value);
      return origin === new URL(url).origin ? token : undefined;
    } catch {
      return undefined;
    }
  }

  async installPack(
    packId: LocalTtsPackId,
    options: { url?: string; sha256?: string; bearerToken?: string } = {},
  ): Promise<LocalTtsOpResult> {
    if (this.disposed) {
      return {
        ok: false,
        failure: {
          stage: "local_tts.pack.download",
          code: "ERR_LOCAL_TTS_DISPOSED",
          reason: "LocalTtsRuntime has been disposed",
        },
      };
    }
    const spec = localTtsPackById(packId);
    const previousStudentUrl =
      packId === "looi-vits-zh" ? this.preferences.studentPackUrl?.trim() : undefined;
    const url = options.url?.trim() || previousStudentUrl || spec?.downloadUrl;
    if (!spec || !url) {
      const failure: LocalTtsFailure = {
        stage: "local_tts.pack.download",
        code: "ERR_LOCAL_TTS_NO_DOWNLOAD_URL",
        reason: `Pack '${packId}' requires a custom archive URL or manual directory placement`,
      };
      this.error = failure;
      this.emit();
      return { ok: false, failure };
    }
    let bearerToken: string | undefined;
    if (packId === "looi-vits-zh") {
      try {
        const source = new URL(url);
        if (options.bearerToken === undefined) {
          bearerToken = this.storedStudentToken(url);
        } else if (!options.bearerToken.trim()) {
          this.secretStore?.remove(LOCAL_TTS_STUDENT_TOKEN_SECRET_KEY);
        } else if (source.protocol === "https:") {
          bearerToken = options.bearerToken.trim();
          this.secretStore?.set(
            LOCAL_TTS_STUDENT_TOKEN_SECRET_KEY,
            JSON.stringify({ origin: source.origin, token: bearerToken }),
          );
        } else {
          this.error = {
            stage: "local_tts.pack.download",
            code: "ERR_LOCAL_TTS_INSECURE_AUTH_URL",
            reason: "Bearer authentication requires an https:// model pack URL",
          };
          this.emit();
          return { ok: false, failure: this.error };
        }
      } catch (error) {
        this.error = {
          stage: "local_tts.pack.configure",
          code: "ERR_LOCAL_TTS_SOURCE",
          reason: error instanceof Error ? error.message : String(error),
        };
        this.emit();
        return { ok: false, failure: this.error };
      }
    }
    if (packId === "looi-vits-zh" && options.url?.trim()) {
      const trimmedUrl = options.url.trim();
      if (this.preferences.studentPackUrl !== trimmedUrl) {
        this.preferences = { ...this.preferences, studentPackUrl: trimmedUrl };
        this.storage?.set(LOCAL_TTS_PREFS_STORAGE_KEY, JSON.stringify(this.preferences));
      }
    }
    const sha = options.sha256 ?? spec.expectedSha256;
    this.error = null;
    this.activeDownloadCalls += 1;
    if (this.downloadPollTimer === undefined) {
      this.downloadPollTimer = setInterval(() => {
        if (this.disposed) return;
        this.pollDownloadStatus();
      }, this.pollIntervalMs);
    }

    try {
      const opPromise = bearerToken
        ? this.host.installPack(packId, url, sha, bearerToken)
        : this.host.installPack(packId, url, sha);
      this.pollDownloadStatus();
      const result = await opPromise;
      if (!this.disposed) {
        this.packs = this.host.listPacks();
        this.download = this.host.downloadStatus();
        this.model = this.host.modelStatus();
        if (!result.ok && result.failure) {
          this.error = result.failure;
        }
        this.emit();
      }
      return result;
    } catch (cause) {
      const failure: LocalTtsFailure = {
        stage: "local_tts.pack.download",
        code: "ERR_LOCAL_TTS_DOWNLOAD_EXCEPTION",
        reason: cause instanceof Error ? cause.message : String(cause),
      };
      if (!this.disposed) {
        this.download = this.host.downloadStatus();
        this.error = failure;
        this.emit();
      }
      return { ok: false, failure };
    } finally {
      this.activeDownloadCalls = Math.max(0, this.activeDownloadCalls - 1);
      if (this.activeDownloadCalls === 0) {
        this.stopDownloadPoller();
      }
    }
  }

  cancelDownload(): void {
    this.host.cancelDownload();
    this.pollDownloadStatus();
  }

  async removePack(packId: LocalTtsPackId): Promise<LocalTtsOpResult> {
    if (
      (this.model.loaded && this.model.packId === packId) ||
      this.loadingPackId === packId
    ) {
      this.stop();
    }
    const result = await this.host.removePack(packId);
    if (!this.disposed) {
      this.packs = this.host.listPacks();
      this.model = this.host.modelStatus();
      if (!result.ok && result.failure) {
        this.error = result.failure;
      }
      this.emit();
    }
    return result;
  }

  async unloadModel(): Promise<LocalTtsSnapshot> {
    this.stop();
    this.model = await this.host.unloadModel();
    this.emit();
    return this.snapshot();
  }

  stop(): void {
    const hadPlayback = this.ownsAudio || this.phase === "speaking";
    const hadActivity = hadPlayback || this.phase === "loading" || this.activeCascadedSynth > 0;
    this.generation += 1;
    this.loadingPackId = null;
    if (hadActivity) {
      this.host.cancel();
    }
    if (hadPlayback) {
      this.audio.clearPlayback();
    }
    this.releaseAudioIfOwned();
    this.phase = "idle";
    this.speakingText = "";
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    this.stopDownloadPoller();
    this.host.cancelDownload();
    this.stop();
  }

  async preview(
    options: LocalTtsSpeakOptions & { sampleText?: string } = {},
  ): Promise<LocalTtsSpeakResult> {
    const selected = this.resolveVoice(options);
    const resolved = this.isPackReady(selected.packId)
      ? selected
      : this.resolveVoiceForText(localTtsPreviewSample(selected.language), options);
    const sample =
      options.sampleText?.trim() || localTtsPreviewSample(resolved.language);
    return this.speak(sample, {
      ...options,
      language: resolved.language,
      voiceId: options.voiceId ?? (options.language || selected.id !== resolved.id ? resolved.id : undefined),
      customZhSid:
        options.customZhSid !== undefined
          ? options.customZhSid
          : options.voiceId === undefined && resolved.packId === "zh-vits-theresa"
            ? this.preferences.customZhSid
            : undefined,
    });
  }

  private isPackReady(packId: LocalTtsPackId): boolean {
    const status = this.packs.find((p) => p.id === packId);
    return Boolean(status?.installed && status.complete && !status.manifestError);
  }

  /** Returns true when the host supports local TTS and the active (or any auto-routable) voice pack is installed and complete. */
  isReadyForSynthesis(options: LocalTtsSpeakOptions = {}): boolean {
    if (this.disposed || !this.host.supported()) return false;
    if (!options.voiceId && !options.language && this.preferences.autoLanguage) {
      return this.packs.some((p) => p.installed && p.complete && !p.manifestError);
    }
    const voice = this.resolveVoice(options);
    return this.isPackReady(voice.packId);
  }

  /**
   * Synthesizes a single text chunk to 24 kHz mono PCM16LE without touching shared VoiceAudio.
   * Calls are serialized so concurrent cascaded prefetch workers never contend on single-model residency.
   */
  synthesizePcm24k(
    text: string,
    options: LocalTtsSpeakOptions & { readonly signal?: AbortSignal } = {},
  ): Promise<
    | { readonly ok: true; readonly pcm24k: Uint8Array }
    | { readonly ok: false; readonly cancelled: boolean; readonly failure?: LocalTtsFailure }
  > {
    const generation = this.generation;
    const cancelled = () => this.disposed || this.generation !== generation || options.signal?.aborted;
    const run = async (): Promise<
      | { readonly ok: true; readonly pcm24k: Uint8Array }
      | { readonly ok: false; readonly cancelled: boolean; readonly failure?: LocalTtsFailure }
    > => {
      if (cancelled()) {
        return { ok: false, cancelled: true };
      }
      const trimmed = text.trim();
      if (!trimmed) {
        return { ok: true, pcm24k: new Uint8Array(0) };
      }
      if (!this.host.supported()) {
        return {
          ok: false,
          cancelled: false,
          failure: {
            stage: "local_tts.host",
            code: "ERR_LOCAL_TTS_UNSUPPORTED_HOST",
            reason: "Local TTS engine is available on iOS and Android",
          },
        };
      }
      this.packs = this.host.listPacks();
      const voice = this.resolveVoiceForText(trimmed, options);
      const speed = clampSpeed(options.speed, this.preferences.speed);
      const packStatus = this.packs.find((p) => p.id === voice.packId);
      if (!packStatus?.installed) {
        return {
          ok: false,
          cancelled: false,
          failure: {
            stage: "local_tts.pack.resolve",
            code: "ERR_LOCAL_TTS_PACK_NOT_INSTALLED",
            reason: `Local TTS pack '${voice.packId}' is not installed`,
          },
        };
      }
      if (packStatus.manifestError) {
        return {
          ok: false,
          cancelled: false,
          failure: {
            stage: "local_tts.pack.manifest",
            code: "ERR_LOCAL_TTS_INVALID_MANIFEST",
            reason: packStatus.manifestError,
          },
        };
      }
      if (!packStatus.complete) {
        return {
          ok: false,
          cancelled: false,
          failure: {
            stage: "local_tts.pack.resolve",
            code: "ERR_LOCAL_TTS_INCOMPLETE_PACK",
            reason: `Local TTS pack '${voice.packId}' is missing files: ${packStatus.missingFiles.join(", ")}`,
          },
        };
      }

      this.model = this.host.modelStatus();
      let effectiveSid = voice.sid;
      if (voice.packId === "zh-vits-theresa") {
        const customSid =
          options.customZhSid !== undefined
            ? clampZhSid(options.customZhSid)
            : options.voiceId === undefined
              ? this.preferences.customZhSid
              : null;
        if (customSid !== null) effectiveSid = customSid;
      } else if (voice.packId === "looi-vits-zh" && packStatus.manifestSid != null) {
        effectiveSid = packStatus.manifestSid;
      }

      if (!this.model.loaded || this.model.packId !== voice.packId) {
        this.loadingPackId = voice.packId;
        let loadRes: LocalTtsLoadResult;
        try {
          loadRes = await this.host.loadModel(voice.packId);
        } finally {
          if (this.loadingPackId === voice.packId) {
            this.loadingPackId = null;
          }
        }
        this.model = this.host.modelStatus();
        this.emit();
        if (cancelled()) {
          return { ok: false, cancelled: true };
        }
        if (!loadRes.ok) {
          return {
            ok: false,
            cancelled: false,
            failure: loadRes.failure ?? {
              stage: "local_tts.engine.load",
              code: "ERR_LOCAL_TTS_ENGINE_INIT",
              reason: `Failed to load local TTS pack '${voice.packId}'`,
            },
          };
        }
        if (voice.packId === "looi-vits-zh" && loadRes.manifestSid != null) {
          effectiveSid = loadRes.manifestSid;
        }
      }

      if (cancelled()) {
        return { ok: false, cancelled: true };
      }

      const onAbort = () => {
        this.host.cancel();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.activeCascadedSynth += 1;
      try {
        const synthLang = this.synthesisLanguage(voice, options, trimmed);
        const synthRes = await this.host.synthesize(
          trimmed,
          effectiveSid,
          speed,
          synthLang,
        );
        if (cancelled() || synthRes.cancelled) {
          return { ok: false, cancelled: true };
        }
        if (!synthRes.ok) {
          return {
            ok: false,
            cancelled: false,
            failure: synthRes.failure ?? {
              stage: "local_tts.engine.synthesize",
              code: "ERR_LOCAL_TTS_SYNTH_FAILED",
              reason: "Local TTS synthesis failed",
            },
          };
        }
        return { ok: true, pcm24k: synthRes.pcm24k };
      } finally {
        this.activeCascadedSynth = Math.max(0, this.activeCascadedSynth - 1);
        options.signal?.removeEventListener("abort", onAbort);
      }
    };

    const next = this.cascadedSynthQueue.then(run, run);
    this.cascadedSynthQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * Adapts this runtime as a CascadedLocalTtsPort for CascadedVoiceSession.
   * When `autoLanguage` is enabled, routes each chunk automatically between Chinese VITS
   * and multilingual Supertonic 3 based on the chunk's detected language (with safe fallback
   * to installed packs).
   */
  asCascadedTtsPort() {
    return {
      isReady: () => this.isReadyForSynthesis(),
      isPlaybackActive: () => this.phase === "loading" || this.phase === "speaking",
      voiceSignature: () => {
        const studentPack = this.packs.find((p) => p.id === "looi-vits-zh");
        const studentMeta =
          studentPack?.installed && studentPack.complete
            ? `${studentPack.manifestName ?? ""}:${studentPack.manifestVersion ?? ""}:${studentPack.manifestSid ?? ""}`
            : "";
        return [
          this.preferences.voiceId,
          this.preferences.autoLanguage ? "auto" : this.preferences.language,
          this.preferences.customZhSid ?? "",
          this.preferences.speed,
          studentMeta,
        ].join("|");
      },
      // The conversation locale is coarser than the seven synthesis languages.
      // Let the chunk text or the pinned voice select the language.
      synthesizePcm24k: (
        text: string,
        opts: { readonly lang?: string; readonly signal: AbortSignal },
      ) => this.synthesizePcm24k(text, { signal: opts.signal }),
    };
  }

  async speak(
    text: string,
    options: LocalTtsSpeakOptions = {},
  ): Promise<LocalTtsSpeakResult> {
    if (this.disposed) {
      return {
        completed: false,
        cancelled: false,
        sentencesSpoken: 0,
        firstChunkMs: null,
        synthMs: 0,
        rtf: null,
        failure: {
          stage: "local_tts.runtime",
          code: "ERR_LOCAL_TTS_DISPOSED",
          reason: "LocalTtsRuntime has been disposed",
        },
      };
    }

    const sentences = splitTtsSentences(text);
    if (sentences.length === 0) {
      return {
        completed: true,
        cancelled: false,
        sentencesSpoken: 0,
        firstChunkMs: null,
        synthMs: 0,
        rtf: null,
      };
    }

    // Preempt any previous active local TTS run synchronously before awaiting anything.
    const wasSpeaking = this.phase === "speaking" || this.ownsAudio;
    const wasActive = wasSpeaking || this.phase === "loading";
    this.generation += 1;
    const myGen = this.generation;
    this.loadingPackId = null;
    if (wasActive) {
      this.host.cancel();
    }
    if (wasSpeaking) {
      this.audio.clearPlayback();
    }

    const speed = clampSpeed(options.speed, this.preferences.speed);
    const startedAt = Date.now();
    this.error = null;
    this.speakingText = text.trim();

    let sentencesSpoken = 0;
    let firstChunkMs: number | null = null;
    let totalSynthMs = 0;
    let totalAudioMs = 0;
    let touchedAudio = wasSpeaking;

    try {
      if (!this.host.supported()) {
        return this.failSpeak(myGen, {
          stage: "local_tts.host",
          code: "ERR_LOCAL_TTS_UNSUPPORTED_HOST",
          reason: "Local TTS engine is available on iOS and Android",
        }, touchedAudio);
      }

      // Refresh pack inventory to confirm target pack is installed and manifest is valid.
      this.packs = this.host.listPacks();
      const voice = this.resolveVoiceForText(text, options);
      const packStatus = this.packs.find((p) => p.id === voice.packId);
      if (!packStatus?.installed) {
        return this.failSpeak(myGen, {
          stage: "local_tts.pack.resolve",
          code: "ERR_LOCAL_TTS_PACK_NOT_INSTALLED",
          reason: `Local TTS pack '${voice.packId}' is not installed`,
        }, touchedAudio);
      }
      if (packStatus.manifestError) {
        return this.failSpeak(myGen, {
          stage: "local_tts.pack.manifest",
          code: "ERR_LOCAL_TTS_INVALID_MANIFEST",
          reason: packStatus.manifestError,
        }, touchedAudio);
      }
      if (!packStatus.complete) {
        return this.failSpeak(myGen, {
          stage: "local_tts.pack.resolve",
          code: "ERR_LOCAL_TTS_INCOMPLETE_PACK",
          reason: `Local TTS pack '${voice.packId}' is missing files: ${packStatus.missingFiles.join(", ")}`,
        }, touchedAudio);
      }

      this.model = this.host.modelStatus();
      let effectiveSid = voice.sid;
      if (voice.packId === "zh-vits-theresa") {
        // Explicit `options.voiceId` previews/speaks that preset's sid unless `options.customZhSid` overrides it.
        const customSid =
          options.customZhSid !== undefined
            ? clampZhSid(options.customZhSid)
            : options.voiceId === undefined
              ? this.preferences.customZhSid
              : null;
        if (customSid !== null) effectiveSid = customSid;
      } else if (voice.packId === "looi-vits-zh" && packStatus.manifestSid != null) {
        effectiveSid = packStatus.manifestSid;
      }

      // Preempt any active voice session before loading/switching the single resident TTS model.
      try {
        this.phase = "loading";
        this.beforeStartAudio?.();
      } catch (cause) {
        return this.failSpeak(
          myGen,
          {
            stage: "local_tts.playback.start",
            code: "ERR_LOCAL_TTS_AUDIO_START",
            reason: cause instanceof Error ? cause.message : String(cause),
          },
          touchedAudio,
        );
      }

      if (!this.model.loaded || this.model.packId !== voice.packId) {
        this.phase = "loading";
        this.loadingPackId = voice.packId;
        this.emit();
        let loadRes: LocalTtsLoadResult;
        try {
          loadRes = await this.host.loadModel(voice.packId);
        } finally {
          if (this.loadingPackId === voice.packId) {
            this.loadingPackId = null;
          }
        }
        if (this.disposed || this.generation !== myGen) {
          return this.cancelledResult();
        }
        this.model = this.host.modelStatus();
        if (!loadRes.ok) {
          return this.failSpeak(
            myGen,
            loadRes.failure ?? {
              stage: "local_tts.engine.load",
              code: "ERR_LOCAL_TTS_ENGINE_INIT",
              reason: `Failed to load local TTS pack '${voice.packId}'`,
            },
            touchedAudio,
          );
        }
        if (voice.packId === "looi-vits-zh" && loadRes.manifestSid != null) {
          effectiveSid = loadRes.manifestSid;
        }
      }

      if (this.disposed || this.generation !== myGen) {
        return this.cancelledResult();
      }

      // Ensure shared VoiceAudio is running in playback-only mode without opening microphone.
      // Always retry `start(false)` when not `"running"` so a prior transient error can recover.
      try {
        const audioStatus = this.audio.status();
        if (audioStatus.state !== "running") {
          this.audio.start(false);
          this.ownsAudio = true;
        }
        touchedAudio = true;
      } catch (cause) {
        return this.failSpeak(
          myGen,
          {
            stage: "local_tts.playback.start",
            code: "ERR_LOCAL_TTS_AUDIO_START",
            reason: cause instanceof Error ? cause.message : String(cause),
          },
          touchedAudio,
        );
      }

      this.phase = "speaking";
      this.emit();

      for (const sentence of sentences) {
        if (this.disposed || this.generation !== myGen) {
          return this.cancelledResult(sentencesSpoken, firstChunkMs, totalSynthMs, totalAudioMs);
        }
        const synthLang = this.synthesisLanguage(voice, options, sentence);
        const synthRes = await this.host.synthesize(
          sentence,
          effectiveSid,
          speed,
          synthLang,
        );
        if (this.disposed || this.generation !== myGen || synthRes.cancelled) {
          if (synthRes.cancelled && !this.disposed && this.generation === myGen) this.stop();
          return this.cancelledResult(sentencesSpoken, firstChunkMs, totalSynthMs, totalAudioMs);
        }
        if (!synthRes.ok) {
          return this.failSpeak(
            myGen,
            synthRes.failure ?? {
              stage: "local_tts.engine.synthesize",
              code: "ERR_LOCAL_TTS_SYNTH_FAILED",
              reason: "Local TTS synthesis failed",
            },
            touchedAudio,
            sentencesSpoken,
            firstChunkMs,
            totalSynthMs,
            totalAudioMs,
          );
        }

        totalSynthMs += synthRes.synthMs;
        totalAudioMs += synthRes.durationMs;
        if (firstChunkMs === null && synthRes.pcm24k.length > 0) {
          firstChunkMs = Math.max(0, Date.now() - startedAt);
        }

        const enqueueFailure = await enqueueLocalPcm(
          this.audio, synthRes.pcm24k, () => this.disposed || this.generation !== myGen,
          { highWaterMs: this.highWaterMs, maxWaitMs: this.maxWaitMs, pollIntervalMs: this.pollIntervalMs },
        );
        if (enqueueFailure === "cancelled") {
          return this.cancelledResult(sentencesSpoken, firstChunkMs, totalSynthMs, totalAudioMs);
        }
        if (enqueueFailure) {
          return this.failSpeak(
            myGen,
            enqueueFailure,
            touchedAudio,
            sentencesSpoken,
            firstChunkMs,
            totalSynthMs,
            totalAudioMs,
          );
        }
        sentencesSpoken += 1;
      }

      // Drain remaining queued playback so completion matches audible finish.
      const drainFailure = await this.waitForPlaybackDrain(myGen);
      if (drainFailure === "cancelled") {
        return this.cancelledResult(sentencesSpoken, firstChunkMs, totalSynthMs, totalAudioMs);
      }
      if (drainFailure) {
        return this.failSpeak(
          myGen,
          drainFailure,
          touchedAudio,
          sentencesSpoken,
          firstChunkMs,
          totalSynthMs,
          totalAudioMs,
        );
      }

      const rtf = totalAudioMs > 0 ? totalSynthMs / totalAudioMs : null;
      if (this.generation === myGen) {
        this.lastFirstChunkMs = firstChunkMs;
        this.lastSynthMs = totalSynthMs;
        this.lastRtf = rtf;
        this.releaseAudioIfOwned();
        this.phase = "idle";
        this.speakingText = "";
        this.model = this.host.modelStatus();
        this.emit();
      }
      return {
        completed: true,
        cancelled: false,
        sentencesSpoken,
        firstChunkMs,
        synthMs: totalSynthMs,
        rtf,
      };
    } catch (cause) {
      return this.failSpeak(
        myGen,
        {
          stage: "local_tts.runtime",
          code: "ERR_LOCAL_TTS_UNEXPECTED",
          reason: cause instanceof Error ? cause.message : String(cause),
        },
        touchedAudio,
        sentencesSpoken,
        firstChunkMs,
        totalSynthMs,
        totalAudioMs,
      );
    }
  }

  private synthesisLanguage(
    voice: LocalTtsVoicePreset,
    options: LocalTtsSpeakOptions,
    text: string,
  ): LocalTtsLanguageCode | undefined {
    if (voice.packId !== "looi-vits-zh") return voice.supertonicLang;
    if (options.language) return options.language;
    if (options.voiceId || !this.preferences.autoLanguage) return voice.language;
    return this.detectChunkLanguage(text, voice.language);
  }

  private resolveVoice(options: LocalTtsSpeakOptions): LocalTtsVoicePreset {
    if (options.voiceId) {
      const matched = localTtsVoiceById(options.voiceId);
      if (matched) return matched;
    }
    if (options.language && options.language !== this.preferences.language) {
      const voices = localTtsVoicesForLanguage(options.language);
      if (voices[0]) return voices[0];
    }
    return (
      localTtsVoiceById(this.preferences.voiceId) ??
      localTtsVoicesForLanguage(this.preferences.language)[0] ??
      LOCAL_TTS_VOICES[0]!
    );
  }

  private pickVoiceForLanguage(language: LocalTtsLanguageCode): LocalTtsVoicePreset {
    const base = this.resolveVoice({});
    if (language === base.language && this.isPackReady(base.packId)) return base;
    const candidates = localTtsVoicesForLanguage(language).filter((voice) => this.isPackReady(voice.packId));
    const suffix = base.id.includes("-") ? base.id.slice(base.id.indexOf("-") + 1) : "";
    if (suffix) {
      const sameSlot = candidates.find((v) => v.id === `${language}-${suffix}`);
      if (sameSlot) return sameSlot;
    }
    const sameGender = candidates.find((v) => v.gender === base.gender);
    return sameGender ?? candidates[0] ?? base;
  }

  /**
   * Detects the language of a chunk while carrying over the most recent Latin language
   * within a 20 s window so ambiguous chunks (e.g. spelled-out letters or proper nouns)
   * stay in the active turn's language instead of flipping to English.
   */
  private detectChunkLanguage(
    text: string,
    preferredFallback: LocalTtsLanguageCode,
  ): LocalTtsLanguageCode {
    const now = Date.now();
    const fallback: LocalTtsLanguageCode =
      preferredFallback === "de" ||
      preferredFallback === "fr" ||
      preferredFallback === "it" ||
      preferredFallback === "en"
        ? preferredFallback
        : this.lastAutoLatinLang && now - this.lastAutoLatinLang.ts < 20_000
          ? this.lastAutoLatinLang.lang
          : preferredFallback;
    const detected = detectLocalTtsLanguage(text, fallback);
    if (detected === "de" || detected === "fr" || detected === "it" || detected === "en") {
      this.lastAutoLatinLang = { lang: detected, ts: now };
    } else {
      this.lastAutoLatinLang = null;
    }
    return detected;
  }

  /**
   * Selects the best voice preset for `text`.
   * When `preferences.autoLanguage` is enabled and the caller did not pin a voice/language,
   * detects the text language and routes to the matching installed pack, falling back cleanly
   * to an installed pack when only one pack is present.
   */
  private resolveVoiceForText(
    text: string,
    options: LocalTtsSpeakOptions,
  ): LocalTtsVoicePreset {
    if (options.voiceId || options.language || !this.preferences.autoLanguage) {
      return this.resolveVoice(options);
    }
    const detectedLang = this.detectChunkLanguage(text, this.preferences.language);
    // If the user explicitly selected the student voice (`looi-vits-zh`) and its manifest
    // declares support for `detectedLang` (e.g., multilingual 7-lang student pack), keep it.
    const configured = this.resolveVoice({});
    if (configured.packId === "looi-vits-zh" && this.isPackReady("looi-vits-zh")) {
      const studentPack = this.packs.find((p) => p.id === "looi-vits-zh");
      const declared = studentPack?.manifestLanguages;
      if (
        Array.isArray(declared) &&
        declared.some((lang) => lang.toLowerCase() === detectedLang)
      ) {
        return configured;
      }
    }
    const preferred = this.pickVoiceForLanguage(detectedLang);
    if (this.isPackReady(preferred.packId)) {
      return preferred;
    }
    // Fall back to user's configured default voice if its pack is ready.
    if (configured.packId !== preferred.packId && this.isPackReady(configured.packId)) {
      return configured;
    }
    // Otherwise fall back to any ready installed pack (preserving detected supertonicLang if supertonic is ready).
    if (this.isPackReady("supertonic-3-int8")) {
      const lang: Exclude<LocalTtsLanguageCode, "zh"> =
        detectedLang === "zh" ? "en" : detectedLang;
      return this.pickVoiceForLanguage(lang);
    }
    if (this.isPackReady("zh-vits-theresa")) {
      return localTtsVoiceById("zh-f1") ?? LOCAL_TTS_VOICES[0]!;
    }
    if (this.isPackReady("looi-vits-zh")) {
      return localTtsVoiceById("looi-zh-student") ?? LOCAL_TTS_VOICES[0]!;
    }
    return preferred;
  }

  private async waitForPlaybackDrain(
    myGen: number,
  ): Promise<LocalTtsFailure | "cancelled" | null> {
    const deadline = Date.now() + this.maxWaitMs;
    for (;;) {
      if (this.disposed || this.generation !== myGen) return "cancelled";
      const status = this.audio.status();
      if (status.state === "error") {
        return {
          stage: "local_tts.playback",
          code: "ERR_LOCAL_TTS_AUDIO_ERROR",
          reason: status.error || "VoiceAudio entered error state",
        };
      }
      if (status.state !== "running") {
        return {
          stage: "local_tts.playback",
          code: "ERR_LOCAL_TTS_AUDIO_STOPPED",
          reason: `VoiceAudio stopped before playback drained (state=${status.state})`,
        };
      }
      if (status.queuedPlaybackMs <= 0) {
        return null;
      }
      if (Date.now() > deadline) {
        return {
          stage: "local_tts.playback.drain",
          code: "ERR_LOCAL_TTS_DRAIN_TIMEOUT",
          reason: `Playback queue did not drain within ${this.maxWaitMs} ms`,
        };
      }
      await delay(this.pollIntervalMs);
    }
  }

  private failSpeak(
    myGen: number,
    failure: LocalTtsFailure,
    touchedAudio: boolean,
    sentencesSpoken = 0,
    firstChunkMs: number | null = null,
    synthMs = 0,
    audioMs = 0,
  ): LocalTtsSpeakResult {
    if (this.generation === myGen) {
      if (touchedAudio) {
        this.audio.clearPlayback();
      }
      this.releaseAudioIfOwned();
      this.phase = "error";
      this.speakingText = "";
      this.error = failure;
      this.model = this.host.modelStatus();
      this.emit();
    }
    return {
      completed: false,
      cancelled: false,
      sentencesSpoken,
      firstChunkMs,
      synthMs,
      rtf: audioMs > 0 ? synthMs / audioMs : null,
      failure,
    };
  }

  private cancelledResult(
    sentencesSpoken = 0,
    firstChunkMs: number | null = null,
    synthMs = 0,
    audioMs = 0,
  ): LocalTtsSpeakResult {
    return {
      completed: false,
      cancelled: true,
      sentencesSpoken,
      firstChunkMs,
      synthMs,
      rtf: audioMs > 0 ? synthMs / audioMs : null,
    };
  }

  private releaseAudioIfOwned(): void {
    if (this.ownsAudio) {
      this.ownsAudio = false;
      try {
        this.audio.stop();
      } catch {
        // Best-effort teardown when releasing our playback-only handle.
      }
    }
  }

  private pollDownloadStatus(): void {
    const next = this.host.downloadStatus();
    if (
      next.active !== this.download.active ||
      next.packId !== this.download.packId ||
      next.stage !== this.download.stage ||
      next.downloadedBytes !== this.download.downloadedBytes ||
      next.totalBytes !== this.download.totalBytes ||
      next.errorCode !== this.download.errorCode ||
      next.errorReason !== this.download.errorReason
    ) {
      this.download = next;
      this.emit();
    }
  }

  private stopDownloadPoller(): void {
    if (this.downloadPollTimer !== undefined) {
      clearInterval(this.downloadPollTimer);
      this.downloadPollTimer = undefined;
    }
  }

  private emit(): void {
    if (this.disposed) return;
    this.onState?.(this.snapshot());
  }
}


export async function enqueueLocalPcm(
  audio: Pick<LocalTtsAudioPort, "enqueue" | "status">,
  pcm24k: Uint8Array,
  cancelled: () => boolean,
  {
    highWaterMs = LOCAL_TTS_HIGH_WATER_MS,
    maxWaitMs = MAX_DRAIN_WAIT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    onChunk,
  }: {
    highWaterMs?: number;
    maxWaitMs?: number;
    pollIntervalMs?: number;
    onChunk?: (pcm: Uint8Array) => void;
  } = {},
): Promise<LocalTtsFailure | "cancelled" | null> {
  const usableLength = pcm24k.length & ~1;
  for (let offset = 0; offset < usableLength; offset += LOCAL_TTS_CHUNK_BYTES) {
    if (cancelled()) return "cancelled";
    const end = Math.min(offset + LOCAL_TTS_CHUNK_BYTES, usableLength);
    const slice = pcm24k.subarray(offset, end);

    let retries = 0;
    const waitDeadline = Date.now() + maxWaitMs;
    for (;;) {
      if (cancelled()) return "cancelled";
      const status = audio.status();
      if (status.state === "error") {
        return {
          stage: "local_tts.playback",
          code: "ERR_LOCAL_TTS_AUDIO_ERROR",
          reason: status.error || "VoiceAudio entered error state",
        };
      }
      if (status.state !== "running") {
        return {
          stage: "local_tts.playback",
          code: "ERR_LOCAL_TTS_AUDIO_STOPPED",
          reason: `VoiceAudio is not running (state=${status.state})`,
        };
      }
      if (status.queuedPlaybackMs > highWaterMs) {
        if (Date.now() > waitDeadline) {
          return {
            stage: "local_tts.playback.backpressure",
            code: "ERR_LOCAL_TTS_BACKPRESSURE_TIMEOUT",
            reason: `Playback queue remained above ${highWaterMs} ms for ${maxWaitMs} ms`,
          };
        }
        await delay(pollIntervalMs);
        continue;
      }
      try {
        audio.enqueue(slice, LOCAL_TTS_SAMPLE_RATE);
      onChunk?.(slice);
        break;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (message.includes("queue is full") && retries < MAX_FULL_QUEUE_RETRIES) {
          retries += 1;
          await delay(pollIntervalMs);
          continue;
        }
        return {
          stage: "local_tts.playback.enqueue",
          code: "ERR_LOCAL_TTS_ENQUEUE_FAILED",
          reason: message,
        };
      }
    }
  }
  return null;
}
