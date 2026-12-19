import type { SpeechRegion } from "./vad.ts";

export interface TimedWord {
  word: string;
  start: number;
  end: number;
}

/** whisper-1 `words[]` entries carry no punctuation around the word; inner apostrophes and hyphens stay. */
export function splitWords(text: string): string[] {
  return text.split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean);
}

/** Scripts written without spaces: the estimator spreads them per character group instead of per word. */
const NO_SPACE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * ESTIMATED word times: spreads the words over the voiced time of the segment (VAD regions, pauses skipped) in
 * proportion to their length in characters, plus one character of spacing. No acoustic alignment happens here;
 * the response says so in `x-speech-bridge-word-timing: estimated`.
 */
export function estimateWordTimes(text: string, regions: readonly SpeechRegion[]): TimedWord[] {
  const words = NO_SPACE_SCRIPT.test(text) && !/\s/.test(text.trim())
    ? Array.from(text.replace(/[\p{P}\s]/gu, ""))
    : splitWords(text);
  const voiced = regions.filter((r) => r.end > r.start);
  if (!words.length || !voiced.length) return [];
  const totalVoiced = voiced.reduce((n, r) => n + (r.end - r.start), 0);
  const weights = words.map((w) => Array.from(w).length + 1);
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  // Map "voiced seconds since the segment start" back to the clock, skipping the pauses between regions.
  const clock = (voicedSec: number): number => {
    let left = voicedSec;
    for (const r of voiced) {
      const length = r.end - r.start;
      if (left <= length + 1e-9) return r.start + left;
      left -= length;
    }
    return voiced[voiced.length - 1]!.end;
  };
  const out: TimedWord[] = [];
  let cursor = 0;
  for (let i = 0; i < words.length; i++) {
    const share = (weights[i]! / totalWeight) * totalVoiced;
    const startVoiced = cursor;
    // The trailing "space" character belongs to the gap after the word, not to the word.
    const endVoiced = cursor + share * ((weights[i]! - 1) / weights[i]!);
    cursor += share;
    let start = clock(startVoiced);
    const end = clock(endVoiced);
    // A word never starts inside a pause: if the start fell on a region end, move it to the next region start.
    const inside = voiced.some((r) => start >= r.start - 1e-9 && start < r.end - 1e-6);
    const next = inside ? undefined : voiced.find((r) => r.start > start);
    if (next) start = next.start;
    out.push({ word: words[i]!, start: round3(start), end: round3(Math.max(start, end)) });
  }
  return out;
}

export const round3 = (x: number) => Math.round(x * 1000) / 1000;
