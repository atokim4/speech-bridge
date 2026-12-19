/**
 * Timing accuracy of the bridge against generator ground truth (fixtures from make_fixtures.py).
 *
 * The upstream is a "perfect ASR" stub: it finds each uploaded clip inside the fixture by exact sample match and
 * answers with the true words whose midpoint falls inside the clip. So text is never the source of error; the
 * numbers measure the bridge's own timing (VAD segment edges, word-time estimates).
 *
 * With --aligned, each condition runs a second time with SPEECH_BRIDGE_WORD_TIMING=aligned (needs onnxruntime-node;
 * the model is fetched into SPEECH_BRIDGE_MODEL_DIR on first use) and the CTC-aligned words are scored too.
 *
 *   node scripts/timing/measure.ts <fixture dir> [--aligned] [--json out.json]
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { nodePlatform } from "../../src/platform-node.ts";
import { ANALYSIS_RATE, decodeWav, encodeWav16, resample } from "../../src/transcribe/pcm.ts";
import { estimateWordTimes } from "../../src/transcribe/words.ts";

interface Truth {
  condition: string;
  snr_db: number | null;
  duration: number;
  segments: Array<{ start: number; end: number; text: string }>;
  words: Array<{ word: string; start: number; end: number }>;
}

const toInt16 = (bytes: Uint8Array) => new Int16Array(bytes.buffer.slice(bytes.byteOffset + 44, bytes.byteOffset + bytes.byteLength));

function perfectAsr(fixtureWav: Uint8Array, truth: Truth): typeof fetch {
  const reference = toInt16(encodeWav16(resample(decodeWav(fixtureWav), ANALYSIS_RATE)));
  const locate = (clip: Int16Array): number => {
    // Probe at the loudest sample: digital silence would match anywhere.
    let at = 0;
    for (let i = 0; i < clip.length; i++) if (Math.abs(clip[i]!) > Math.abs(clip[at]!)) at = i;
    const from = Math.max(0, Math.min(at - 32, clip.length - 64));
    const probe = Math.min(64, clip.length - from);
    outer: for (let pos = 0; pos + clip.length <= reference.length; pos++) {
      for (let i = 0; i < probe; i++) if (reference[pos + from + i] !== clip[from + i]) continue outer;
      return pos;
    }
    throw new Error("clip not found in fixture");
  };
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const form = init!.body as FormData;
    const file = form.get("file") as File;
    const clip = toInt16(new Uint8Array(await file.arrayBuffer()));
    const start = locate(clip) / ANALYSIS_RATE;
    const end = start + clip.length / ANALYSIS_RATE;
    const words = truth.words.filter((w) => (w.start + w.end) / 2 >= start && (w.start + w.end) / 2 < end);
    return new Response(JSON.stringify({ text: words.map((w) => w.word).join(" "), languages: [{ code: "en" }] }),
      { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))] ?? NaN;
};
const ms = (x: number) => Math.round(x * 1000);
const stats = (errors: number[]) => ({ mae_ms: ms(mean(errors)), median_ms: ms(quantile(errors, 0.5)), p90_ms: ms(quantile(errors, 0.9)) });

type Body = { segments: Array<{ start: number; end: number; text: string }>; words: Array<{ word: string; start: number; end: number }> };

async function transcribe(wav: Uint8Array, truth: Truth, name: string, extraEnv: Record<string, string>) {
  const env = { ...process.env, SPEECH_BRIDGE_ACCESS_LOG: "off", ...extraEnv };
  const app = createApp(loadConfig(env), { ...nodePlatform(env), fetch: perfectAsr(wav, truth) });
  const form = new FormData();
  form.append("file", new Blob([wav], { type: "audio/wav" }), `${name}.wav`);
  form.append("model", "whisper-1");
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "segment");
  form.append("timestamp_granularities[]", "word");
  const res = await app.fetch(new Request("http://bridge/v1/audio/transcriptions", { method: "POST", body: form,
    headers: { authorization: "Bearer sk-local" } }));
  if (res.status !== 200) throw new Error(`${name}: HTTP ${res.status} ${await res.text()}`);
  return { body: await res.json() as Body, timing: res.headers.get("x-speech-bridge-word-timing") };
}

const wordErrors = (words: Body["words"], truth: Truth, name: string) => {
  if (words.length !== truth.words.length) throw new Error(`${name}: ${words.length} words vs ${truth.words.length}`);
  return words.flatMap((w, i) => [Math.abs(w.start - truth.words[i]!.start), Math.abs(w.end - truth.words[i]!.end)]);
};

async function measure(dir: string, name: string, withAligner: boolean) {
  const wav = new Uint8Array(readFileSync(join(dir, `${name}.wav`)));
  const truth = JSON.parse(readFileSync(join(dir, `${name}.truth.json`), "utf8")) as Truth;
  const { body } = await transcribe(wav, truth, name, { SPEECH_BRIDGE_WORD_TIMING: "estimated" });

  // Segment edges vs the true first/last word of what each segment contains.
  const startErr: number[] = [];
  const endErr: number[] = [];
  let cursor = 0;
  const truthBySegment = body.segments.map((seg) => {
    const n = seg.text.trim().split(/\s+/).filter(Boolean).length;
    const words = truth.words.slice(cursor, cursor + n);
    cursor += n;
    startErr.push(Math.abs(seg.start - words[0]!.start));
    endErr.push(Math.abs(seg.end - words[words.length - 1]!.end));
    return words;
  });
  const wordErr = wordErrors(body.words, truth, name);
  let aligned: ReturnType<typeof stats> | null = null;
  let alignSec: number | null = null;
  if (withAligner) {
    const t0 = performance.now();
    const run = await transcribe(wav, truth, name, { SPEECH_BRIDGE_WORD_TIMING: "aligned" });
    alignSec = Math.round((performance.now() - t0) / 100) / 10;
    if (run.timing !== "aligned") throw new Error(`${name}: word timing came back "${run.timing}", not aligned`);
    aligned = stats(wordErrors(run.body.words, truth, name));
  }
  // Baseline: the same char-rate estimate spread over the whole segment, ignoring the pauses VAD found inside it.
  const naive = body.segments.flatMap((s) => estimateWordTimes(s.text, [{ start: s.start, end: s.end }]));
  const naiveErr = naive.flatMap((w, i) => [Math.abs(w.start - truth.words[i]!.start), Math.abs(w.end - truth.words[i]!.end)]);
  const sentenceStarts = new Set(truth.segments.map((s) => s.start));
  return {
    condition: name, snr_db: truth.snr_db, duration_s: Math.round(truth.duration * 10) / 10,
    sentences: truth.segments.length, bridge_segments: body.segments.length, words: truth.words.length,
    segments_starting_on_a_sentence: truthBySegment.filter((w) => sentenceStarts.has(w[0]!.start)).length,
    segment_start: stats(startErr), segment_end: stats(endErr),
    words_estimated: stats(wordErr), words_naive_baseline: stats(naiveErr),
    words_aligned: aligned, aligned_request_s: alignSec,
  };
}

const dir = process.argv[2];
if (!dir) throw new Error("usage: node scripts/timing/measure.ts <fixture dir> [--json out.json]");
const names = readdirSync(dir).filter((f) => f.endsWith(".truth.json")).map((f) => f.replace(".truth.json", "")).sort();
const results = [];
const withAligner = process.argv.includes("--aligned");
for (const name of names) results.push(await measure(dir, name, withAligner));
const jsonAt = process.argv.indexOf("--json");
if (jsonAt > 0) writeFileSync(process.argv[jsonAt + 1]!, JSON.stringify(results, null, 1));
console.log("| condition | segments (sentences) | seg start MAE / p90 | seg end MAE / p90 | word MAE / p90 (aligned) | word MAE / p90 (estimated) | word MAE, no-pause baseline |");
console.log("|---|---|---|---|---|---|---|");
for (const r of results) {
  console.log(`| ${r.condition} | ${r.bridge_segments} (${r.sentences}) | ${r.segment_start.mae_ms} / ${r.segment_start.p90_ms} ms | ` +
    `${r.segment_end.mae_ms} / ${r.segment_end.p90_ms} ms | ${r.words_aligned ? `${r.words_aligned.mae_ms} / ${r.words_aligned.p90_ms} ms` : "n/a"} | ${r.words_estimated.mae_ms} / ${r.words_estimated.p90_ms} ms | ${r.words_naive_baseline.mae_ms} ms |`);
}
