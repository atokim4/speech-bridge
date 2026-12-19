import { numberWords } from "../fidelity.ts";
import { round3, splitWords, type TimedWord } from "./words.ts";

/**
 * CTC forced alignment, pure TS (no model here). The model side (emissions) comes from the platform: Node runs a
 * wav2vec2 character CTC model on onnxruntime-node (src/align-node.ts); Workers have none and keep estimated words.
 */

/** Character vocabulary of facebook/wav2vec2-base-960h (vocab.json): blank is <pad> = 0, word separator "|" = 4. */
export const WAV2VEC2_EN_VOCAB: Readonly<Record<string, number>> = {
  "|": 4, E: 5, T: 6, A: 7, O: 8, N: 9, I: 10, H: 11, S: 12, R: 13, D: 14, L: 15, U: 16, M: 17, W: 18, C: 19, F: 20,
  G: 21, Y: 22, P: 23, B: 24, V: 25, K: 26, "'": 27, X: 28, J: 29, Q: 30, Z: 31,
};
export const CTC_BLANK = 0;
const SEPARATOR = WAV2VEC2_EN_VOCAB["|"]!;

/** Frame-level class scores for one stretch of audio, as the aligner model produced them. */
export interface Emissions {
  /** Row-major [frames x classes] log-probabilities (log_softmax already applied). */
  logProbs: Float32Array;
  frames: number;
  classes: number;
  /** Seconds per frame (wav2vec2: 320 samples at 16 kHz = 20 ms). */
  frameSec: number;
}

/** What the platform gives the transcriber: audio at 16 kHz in, emissions out. */
export interface WordAligner {
  /** e.g. "wav2vec2-base-960h-int8"; goes to a response header. */
  readonly name: string;
  emissions(samples16k: Float32Array, signal?: AbortSignal): Promise<Emissions>;
}

/**
 * Per-word token ids for the English character vocab. Upper-cases, strips accents ("café" -> CAFE), spells digits
 * ("42" -> FORTY|TWO) and drops anything else the vocab lacks. A word left with no tokens can't be aligned.
 */
export function wordTokens(word: string, vocab: Readonly<Record<string, number>> = WAV2VEC2_EN_VOCAB): number[] {
  const spelled = word.normalize("NFKD").replace(/\p{M}/gu, "")
    .replace(/[’`]/g, "'")
    .replace(/\d+/g, (d) => ` ${d.length > 9 ? [...d].map((x) => numberWords(Number(x))).join(" ") : numberWords(Number(d))} `)
    .toUpperCase().trim();
  const out: number[] = [];
  for (const ch of spelled.replace(/[\s-]+/g, "|")) {
    const id = vocab[ch];
    if (id === undefined) continue;
    if (id === SEPARATOR && (out.length === 0 || out[out.length - 1] === SEPARATOR)) continue;
    out.push(id);
  }
  while (out[out.length - 1] === SEPARATOR) out.pop();
  return out;
}

export interface TokenSpan {
  token: number;
  /** First and last frame (inclusive) where this token was emitted. */
  startFrame: number;
  endFrame: number;
}

/**
 * Viterbi over the CTC trellis (blank-interleaved targets, as in torchaudio.functional.forced_align): the single best
 * frame-to-token path that emits exactly `tokens`. Returns one span per token, or null when the audio has too few
 * frames for the text (each token needs a frame, repeats need a blank between them).
 */
export function forcedAlign(em: Emissions, tokens: readonly number[], blank = CTC_BLANK): TokenSpan[] | null {
  const T = em.frames;
  const L = tokens.length;
  if (L === 0) return [];
  let repeats = 0;
  for (let i = 1; i < L; i++) if (tokens[i] === tokens[i - 1]) repeats++;
  if (T < L + repeats) return null;
  const S = 2 * L + 1;
  const label = (s: number) => (s % 2 === 0 ? blank : tokens[(s - 1) >> 1]!);
  const NEG = -Infinity;
  let prev = new Float64Array(S).fill(NEG);
  let cur = new Float64Array(S);
  // back[t * S + s] = how many states back the best predecessor was (0, 1 or 2).
  const back = new Uint8Array(T * S);
  const lp = em.logProbs;
  const C = em.classes;
  prev[0] = lp[blank]!;
  prev[1] = lp[label(1)]!;
  for (let t = 1; t < T; t++) {
    // Only states that can still reach the end (and were reachable from the start) matter.
    const lo = Math.max(0, S - 2 * (T - t));
    const hi = Math.min(S - 1, 2 * t + 1);
    cur.fill(NEG);
    const row = t * C;
    for (let s = lo; s <= hi; s++) {
      let best = prev[s]!;
      let step = 0;
      if (s >= 1 && prev[s - 1]! > best) {
        best = prev[s - 1]!;
        step = 1;
      }
      if (s >= 2 && s % 2 === 1 && tokens[(s - 1) >> 1] !== tokens[(s - 3) >> 1] && prev[s - 2]! > best) {
        best = prev[s - 2]!;
        step = 2;
      }
      if (best === NEG) continue;
      cur[s] = best + lp[row + label(s)]!;
      back[t * S + s] = step;
    }
    [prev, cur] = [cur, prev];
  }
  let s = prev[S - 1]! >= prev[S - 2]! ? S - 1 : S - 2;
  if (prev[s] === NEG) return null;
  const spans: TokenSpan[] = tokens.map((token) => ({ token, startFrame: -1, endFrame: -1 }));
  for (let t = T - 1; t >= 0; t--) {
    if (s % 2 === 1) {
      const span = spans[(s - 1) >> 1]!;
      if (span.endFrame < 0) span.endFrame = t;
      span.startFrame = t;
    }
    if (t > 0) s -= back[t * S + s]!;
  }
  return spans;
}

/**
 * Aligned word times for one segment. `offsetSec` is where the emission frames start on the file clock. Words the
 * vocab can't spell (other scripts, symbols) get times interpolated between their aligned neighbours.
 */
export function alignWords(em: Emissions, text: string, offsetSec: number): TimedWord[] | null {
  const words = splitWords(text);
  if (!words.length) return [];
  const perWord = words.map((w) => wordTokens(w));
  const tokens: number[] = [];
  const owner: number[] = [];
  perWord.forEach((ids, w) => {
    if (!ids.length) return;
    if (tokens.length) {
      tokens.push(SEPARATOR);
      owner.push(-1);
    }
    for (const id of ids) {
      tokens.push(id);
      owner.push(w);
    }
  });
  if (!tokens.length) return null;
  const spans = forcedAlign(em, tokens);
  if (!spans) return null;
  const first = new Array<number>(words.length).fill(-1);
  const last = new Array<number>(words.length).fill(-1);
  const sep = new Array<number>(words.length).fill(-1);
  let prevWord = -1;
  spans.forEach((span, i) => {
    const w = owner[i]!;
    if (w < 0) {
      if (prevWord >= 0) sep[prevWord] = span.startFrame;
      return;
    }
    prevWord = w;
    if (first[w]! < 0) first[w] = span.startFrame;
    last[w] = span.endFrame;
  });
  const at = (frame: number) => offsetSec + frame * em.frameSec;
  // CTC emits a letter on a frame or two and then blanks, so the last letter's frame ends the word too early. The
  // word-separator token that follows marks where the word really stops; the segment's last word has none.
  const endOf = (w: number) => at(sep[w]! >= 0 ? sep[w]! : last[w]! + 1);
  const times = words.map((_, w) => first[w]! >= 0 ? { start: at(first[w]!), end: endOf(w) } : null);
  return words.map((word, w) => {
    const own = times[w];
    if (own) return { word, start: round3(own.start), end: round3(own.end) };
    // Unspellable word: the gap between the previous aligned word's end and the next one's start.
    const before = times.slice(0, w).reverse().find(Boolean);
    const after = times.slice(w + 1).find(Boolean);
    const start = before?.end ?? after?.start ?? offsetSec;
    const end = Math.max(start, after?.start ?? before?.end ?? start);
    return { word, start: round3(start), end: round3(end) };
  });
}

/** log_softmax per frame, in place. */
export function logSoftmaxRows(values: Float32Array, frames: number, classes: number): Float32Array {
  for (let t = 0; t < frames; t++) {
    const o = t * classes;
    let max = -Infinity;
    for (let c = 0; c < classes; c++) max = Math.max(max, values[o + c]!);
    let sum = 0;
    for (let c = 0; c < classes; c++) sum += Math.exp(values[o + c]! - max);
    const log = max + Math.log(sum);
    for (let c = 0; c < classes; c++) values[o + c] = values[o + c]! - log;
  }
  return values;
}
