/**
 * Offline Doubao TTS synthesizer for `data/unseen_doubao_bench.jsonl` -> 16 kHz mono WAVs.
 * Reads `DOUBAO_TRIAL_KEY` strictly from ephemeral process env; never writes/logs credentials.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const key = process.env.DOUBAO_TRIAL_KEY;
if (!key) {
  console.error("DOUBAO_TRIAL_KEY env var is required.");
  process.exit(2);
}

const DIR = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = path.join(DIR, "data", "unseen_doubao_bench.jsonl");
const OUT_WAV_DIR = path.join(DIR, "data", "unseen_doubao_wav");
fs.mkdirSync(OUT_WAV_DIR, { recursive: true });

function downsample24kTo16kWav(pcm24kBuf) {
  const n24 = Math.floor(pcm24kBuf.length / 2);
  const f24 = new Float32Array(n24);
  for (let i = 0; i < n24; i++) {
    f24[i] = pcm24kBuf.readInt16LE(i * 2) / 32768.0;
  }
  const n16 = Math.max(160, Math.round((n24 * 16000) / 24000));
  const pcm16 = Buffer.alloc(n16 * 2);
  const ratio = n24 / n16;
  for (let i = 0; i < n16; i++) {
    const pos = i * ratio;
    const i0 = Math.min(n24 - 1, Math.floor(pos));
    const i1 = Math.min(n24 - 1, i0 + 1);
    const frac = pos - i0;
    const v = f24[i0] * (1 - frac) + f24[i1] * frac;
    const clamped = Math.max(-1, Math.min(1, v));
    pcm16.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm16.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm16.length, 40);
  return Buffer.concat([header, pcm16]);
}

const items = fs
  .readFileSync(MANIFEST, "utf8")
  .split(/\r?\n/)
  .filter(Boolean)
  .map((l) => JSON.parse(l));

const byVoice = new Map();
let cached = 0;
for (const it of items) {
  const wavPath = path.join(OUT_WAV_DIR, `${it.utt_id}.wav`);
  if (fs.existsSync(wavPath) && fs.statSync(wavPath).size > 2000) {
    cached += 1;
    continue;
  }
  const q = byVoice.get(it.voice) ?? [];
  q.push({ ...it, wavPath });
  byVoice.set(it.voice, q);
}

console.log(`Unseen Doubao bench: total=${items.length}, cached=${cached}, pending=${items.length - cached}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function synthVoice(voice, queue) {
  let idx = 0;
  let ok = 0;
  let fail = 0;
  while (idx < queue.length) {
    const chunk = queue.slice(idx, idx + 30);
    const done = await new Promise((resolve) => {
      let cur = 0;
      let chunks = [];
      let closed = false;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        resolve(cur);
      }, 60000);
      const ws = new WebSocket("wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue", {
        headers: { "X-Api-Key": key },
      });
      const next = () => {
        if (cur >= chunk.length) {
          clearTimeout(timer);
          if (!closed) {
            closed = true;
            try { ws.send(JSON.stringify({ type: "session.close" })); ws.close(); } catch {}
          }
          resolve(cur);
          return;
        }
        chunks = [];
        ws.send(JSON.stringify({ type: "speech_text_buffer.commit", text: chunk[cur].text }));
      };
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({
          type: "session.create",
          session: {
            model: "1.2.6.1",
            instructions: "",
            tools: [],
            audio: {
              input: { format: { type: "pcm", rate: 16000 } },
              output: { format: { type: "pcm_s16le", rate: 24000 }, voice },
            },
          },
        }));
      });
      ws.addEventListener("message", async (ev) => {
        let m;
        try {
          m = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString());
        } catch {
          return;
        }
        if (m.type === "session.created") {
          next();
        } else if (m.type === "response.output_audio.delta" && m.delta) {
          chunks.push(Buffer.from(m.delta, "base64"));
        } else if (m.type === "response.output_audio.done") {
          const buf = Buffer.concat(chunks);
          if (buf.length > 2000) {
            fs.writeFileSync(chunk[cur].wavPath, downsample24kTo16kWav(buf));
            ok += 1;
          } else {
            fail += 1;
          }
          cur += 1;
          await sleep(100);
          next();
        } else if (m.type === "error" || m.type === "session.error") {
          fail += 1;
          clearTimeout(timer);
          try { ws.close(); } catch {}
          resolve(cur + 1);
        }
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        resolve(cur);
      });
    });
    idx += Math.max(1, done);
    await sleep(200);
  }
  return { voice, ok, fail };
}

await Promise.all(
  [...byVoice.entries()].map(async ([voice, q]) => {
    const res = await synthVoice(voice, q);
    console.log(`Unseen bench voice ${res.voice}: ok=${res.ok} fail=${res.fail}`);
  }),
);
console.log("Unseen Doubao benchmark synthesis done.");
