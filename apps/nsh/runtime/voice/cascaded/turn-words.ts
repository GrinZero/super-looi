/** Classification of a short user utterance during AI playback. */
export type TurnWordKind = "backchannel" | "stop" | "speech";

const BACKCHANNEL_PHRASES = [
  "没问题",
  "明白了",
  "知道了",
  "好的",
  "好吧",
  "好嘞",
  "好呀",
  "好好",
  "是的",
  "是啊",
  "对的",
  "对啊",
  "行啊",
  "行吧",
  "嗯哼",
  "嗯呐",
  "嗯啊",
  "明白",
  "懂了",
  "了解",
  "收到",
  "可以",
  "嗯",
  "哦",
  "啊",
  "对",
  "是",
  "好",
  "行",
  "uh huh",
  "mm hmm",
  "got it",
  "i see",
  "alright",
  "mmhmm",
  "uhuh",
  "okay",
  "okey",
  "right",
  "yeah",
  "sure",
  "cool",
  "fine",
  "true",
  "yes",
  "yep",
  "yup",
  "yea",
  "mhm",
  "hmm",
  "aha",
  "mm",
  "ok",
] as const;

const STOP_PHRASES = [
  "不要说了",
  "不用说了",
  "安静一下",
  "别说了",
  "先别说",
  "停一下",
  "等一下",
  "安静点",
  "闭嘴吧",
  "打住吧",
  "不用了",
  "停下",
  "停止",
  "闭嘴",
  "别说",
  "安静",
  "等会",
  "等等",
  "打住",
  "住口",
  "住嘴",
  "算了",
  "停",
  "never mind",
  "nevermind",
  "be quiet",
  "shut up",
  "stop it",
  "hold on",
  "silence",
  "enough",
  "cancel",
  "quiet",
  "pause",
  "stop",
  "hush",
  "wait",
] as const;

const CLAUSE_SPLIT_RE = /[，。！？、；：""''（）()【】\[\]{}<>《》~·…—.,!?;:"'`/\\|@#$%^&*+=_]+/;
const WHITESPACE_RE = /\s+/g;
const NON_LATIN_RE = /[^\u0000-\u007f]/;

interface MatchEntry {
  readonly phrase: string;
  readonly kind: "backchannel" | "stop";
}

const MATCH_ENTRIES: readonly MatchEntry[] = [
  ...STOP_PHRASES.map((phrase) => ({ phrase, kind: "stop" as const })),
  ...BACKCHANNEL_PHRASES.map((phrase) => ({ phrase, kind: "backchannel" as const })),
].sort((a, b) => b.phrase.length - a.phrase.length);

function normalizeClause(raw: string): string {
  return raw.replace(/-/g, " ").replace(WHITESPACE_RE, " ").trim().toLowerCase();
}

function consumeRepeatedAsciiPhrase(text: string, pos: number, phrase: string): number | null {
  if (!text.startsWith(phrase, pos)) return null;
  const end = pos + phrase.length;
  // Require whitespace, end-of-clause, or non-Latin character after an ASCII phrase.
  if (end < text.length && text[end] !== " " && !NON_LATIN_RE.test(text[end]!)) return null;
  return end;
}

function classifyClause(clause: string): "backchannel" | "stop" | "speech" {
  if (!clause) return "backchannel";
  let pos = 0;
  let sawStop = false;
  while (pos < clause.length) {
    while (pos < clause.length && clause[pos] === " ") pos++;
    if (pos >= clause.length) break;

    let matchedEnd: number | null = null;
    let matchedKind: "backchannel" | "stop" | null = null;

    for (const entry of MATCH_ENTRIES) {
      if (NON_LATIN_RE.test(entry.phrase)) {
        if (clause.startsWith(entry.phrase, pos)) {
          matchedEnd = pos + entry.phrase.length;
          matchedKind = entry.kind;
          break;
        }
      } else {
        const nextPos = consumeRepeatedAsciiPhrase(clause, pos, entry.phrase);
        if (nextPos !== null) {
          matchedEnd = nextPos;
          matchedKind = entry.kind;
          break;
        }
      }
    }

    if (matchedEnd === null || matchedKind === null) {
      return "speech";
    }
    if (matchedKind === "stop") {
      sawStop = true;
    }
    pos = matchedEnd;
  }
  return sawStop ? "stop" : "backchannel";
}

/**
 * Classifies a short utterance during AI playback into `'backchannel'`, `'stop'`, or `'speech'`.
 * Strips punctuation, supports Chinese/English reduplications, and returns `'backchannel'` for
 * empty or punctuation-only noise so non-lexical sounds do not interrupt playback.
 */
export function overWords(text: string): TurnWordKind {
  const rawClauses = text.split(CLAUSE_SPLIT_RE);
  let sawStop = false;

  for (const raw of rawClauses) {
    const clause = normalizeClause(raw);
    if (!clause) continue;
    const kind = classifyClause(clause);
    if (kind === "speech") return "speech";
    if (kind === "stop") sawStop = true;
  }

  return sawStop ? "stop" : "backchannel";
}
