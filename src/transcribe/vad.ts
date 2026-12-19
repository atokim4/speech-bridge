import type { Pcm } from "./pcm.ts";

/**
 * Energy VAD on a speech band (Butterworth high-pass + low-pass biquads), with an adaptive threshold between the
 * noise floor and the speech peak, hysteresis on the edges, and gap closing. Pure TS: runs in Node and Workers.
 */
export interface VadOptions {
  frameMs: number;
  bandHz: readonly [number, number];
  /** Gaps shorter than this inside speech (stop consonants, breaths) don't end a region. */
  closeGapMs: number;
  /** Regions shorter than this are dropped (clicks). */
  minSpeechMs: number;
}

export const DEFAULT_VAD: VadOptions = { frameMs: 10, bandHz: [200, 3800], closeGapMs: 160, minSpeechMs: 80 };

export interface SpeechRegion {
  start: number;
  end: number;
}

export interface VadResult {
  frameSec: number;
  /** Per-frame band energy in dB. */
  db: Float32Array;
  thresholdDb: number;
  floorDb: number;
  regions: SpeechRegion[];
}

const SILENT_DB = -120;
/** Band level (dBFS) above which an all-loud file counts as continuous speech rather than noise. */
const CONTINUOUS_SPEECH_DB = -45;
/** Below this floor-to-peak spread there is no usable speech/pause contrast. */
const FLAT_SPREAD_DB = 8;

function biquad(buf: Float32Array, rate: number, cutoff: number, kind: "low" | "high"): void {
  const w0 = (2 * Math.PI * cutoff) / rate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  const b0 = (kind === "low" ? (1 - cos) / 2 : (1 + cos) / 2) / a0;
  const b1 = (kind === "low" ? 1 - cos : -(1 + cos)) / a0;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x0 = buf[i]!;
    const y0 = b0 * x0 + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x0; y2 = y1; y1 = y0;
    buf[i] = y0;
  }
}

export function bandEnergyDb(pcm: Pcm, frameMs: number, band: readonly [number, number]): Float32Array {
  const filtered = Float32Array.from(pcm.samples);
  const nyquist = pcm.sampleRate / 2;
  if (band[0] > 0 && band[0] < nyquist) biquad(filtered, pcm.sampleRate, band[0], "high");
  if (band[1] > 0 && band[1] < nyquist) biquad(filtered, pcm.sampleRate, band[1], "low");
  const size = Math.max(1, Math.round((pcm.sampleRate * frameMs) / 1000));
  const count = Math.ceil(filtered.length / size);
  const db = new Float32Array(count);
  for (let f = 0; f < count; f++) {
    let sum = 0;
    const from = f * size;
    const to = Math.min(filtered.length, from + size);
    for (let i = from; i < to; i++) sum += filtered[i]! * filtered[i]!;
    const power = sum / Math.max(1, to - from);
    db[f] = power > 0 ? Math.max(SILENT_DB, 10 * Math.log10(power)) : SILENT_DB;
  }
  return db;
}

function percentile(sorted: Float32Array, p: number): number {
  if (!sorted.length) return SILENT_DB;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))]!;
}

/** Floor = 10th percentile; peak = 95th percentile of frames clearly above the floor. */
export function adaptiveThreshold(db: Float32Array): { floorDb: number; peakDb: number; thresholdDb: number } {
  const sorted = Float32Array.from(db).sort();
  const floorDb = percentile(sorted, 0.1);
  const loud = sorted.filter((v) => v >= floorDb + 6);
  const peakDb = loud.length ? percentile(loud, 0.95) : floorDb;
  const thresholdDb = Math.max(floorDb + 6, Math.min(floorDb + (peakDb - floorDb) * 0.3, peakDb - 10), peakDb - 35);
  return { floorDb, peakDb, thresholdDb };
}

export function detectSpeech(pcm: Pcm, options: Partial<VadOptions> = {}): VadResult {
  const o = { ...DEFAULT_VAD, ...options };
  const frameSec = o.frameMs / 1000;
  const db = bandEnergyDb(pcm, o.frameMs, o.bandHz);
  const { floorDb, peakDb, thresholdDb } = adaptiveThreshold(db);
  const result: VadResult = { frameSec, db, thresholdDb, floorDb, regions: [] };
  if (!db.length) return result;
  if (peakDb - floorDb < FLAT_SPREAD_DB) {
    // No quiet part to learn a floor from: silence / steady hiss, or loud sound that never pauses (one region;
    // the planner still cuts it at its quietest frames).
    if (floorDb >= CONTINUOUS_SPEECH_DB) result.regions.push({ start: 0, end: pcm.samples.length / pcm.sampleRate });
    return result;
  }

  // Core frames over the threshold, then extend each edge while the energy stays above a lower bar (soft onsets,
  // fricative tails), so edges land where speech starts rather than where it gets loud.
  const lowDb = Math.max(floorDb + 3, thresholdDb - 6);
  const runs: Array<[number, number]> = [];
  let start = -1;
  for (let f = 0; f <= db.length; f++) {
    const on = f < db.length && db[f]! >= thresholdDb;
    if (on && start < 0) start = f;
    else if (!on && start >= 0) {
      runs.push([start, f]);
      start = -1;
    }
  }
  const closeFrames = Math.round(o.closeGapMs / o.frameMs);
  const merged: Array<[number, number]> = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && run[0] - last[1] <= closeFrames) last[1] = run[1];
    else merged.push([run[0], run[1]]);
  }
  const minFrames = Math.round(o.minSpeechMs / o.frameMs);
  let previousEnd = 0;
  for (let i = 0; i < merged.length; i++) {
    let [a, b] = merged[i]!;
    if (b - a < minFrames) continue;
    const nextStart = merged[i + 1]?.[0] ?? db.length;
    while (a > previousEnd && db[a - 1]! >= lowDb) a--;
    while (b < nextStart && db[b]! >= lowDb) b++;
    const last = result.regions[result.regions.length - 1];
    if (last && a * frameSec - last.end <= o.closeGapMs / 1000) last.end = b * frameSec;
    else result.regions.push({ start: a * frameSec, end: b * frameSec });
    previousEnd = b;
  }
  const total = pcm.samples.length / pcm.sampleRate;
  for (const r of result.regions) r.end = Math.min(r.end, total);
  return result;
}

export interface SegmentPlanOptions {
  /** A pause at least this long always ends a segment (if the segment is long enough). */
  splitPauseSec: number;
  /** Segments shorter than this absorb the next region instead of ending. */
  minSegmentSec: number;
  /** Past this length, any pause >= softPauseSec ends the segment (keeps subtitle cues readable). */
  targetSegmentSec: number;
  softPauseSec: number;
  /** Hard cap per upload (gpt-transcribe chunks and whisper's own 30 s window). */
  maxSegmentSec: number;
}

export const DEFAULT_PLAN: SegmentPlanOptions = {
  splitPauseSec: 0.5, minSegmentSec: 1, targetSegmentSec: 10, softPauseSec: 0.2, maxSegmentSec: 30,
};

export interface PlannedSegment {
  start: number;
  end: number;
  /** The speech regions inside, for word-time estimates and no_speech_prob. */
  regions: SpeechRegion[];
}

/**
 * Groups VAD regions into whisper-like segments: split at clear pauses, never longer than maxSegmentSec. A single
 * region longer than the cap is cut at its quietest frame in the last third of the window.
 */
export function planSegments(vad: VadResult, options: Partial<SegmentPlanOptions> = {}): PlannedSegment[] {
  const o = { ...DEFAULT_PLAN, ...options };
  const regions = vad.regions.flatMap((r) => splitLong(r, vad, o.maxSegmentSec));
  const out: PlannedSegment[] = [];
  let current: PlannedSegment | null = null;
  for (const region of regions) {
    if (current) {
      const gap = region.start - current.end;
      const length = current.end - current.start;
      const wouldBe = region.end - current.start;
      const close = wouldBe > o.maxSegmentSec ||
        (length >= o.minSegmentSec && gap >= o.splitPauseSec) ||
        (length >= o.targetSegmentSec && gap >= o.softPauseSec);
      if (!close) {
        current.end = region.end;
        current.regions.push({ ...region });
        continue;
      }
      out.push(current);
    }
    current = { start: region.start, end: region.end, regions: [{ ...region }] };
  }
  if (current) out.push(current);
  return out;
}

function splitLong(region: SpeechRegion, vad: VadResult, max: number): SpeechRegion[] {
  const pieces: SpeechRegion[] = [];
  let start = region.start;
  while (region.end - start > max) {
    const from = Math.floor((start + max * (2 / 3)) / vad.frameSec);
    const to = Math.floor((start + max) / vad.frameSec);
    let quietest = to;
    for (let f = from; f < to; f++) if (vad.db[f]! < vad.db[quietest]!) quietest = f;
    const cut = quietest * vad.frameSec;
    pieces.push({ start, end: cut });
    start = cut;
  }
  pieces.push({ start, end: region.end });
  return pieces;
}

/** Share of the segment's frames under the VAD threshold: the bridge's stand-in for whisper's no_speech_prob. */
export function silenceShare(vad: VadResult, start: number, end: number): number {
  const from = Math.max(0, Math.floor(start / vad.frameSec));
  const to = Math.min(vad.db.length, Math.ceil(end / vad.frameSec));
  if (to <= from) return 1;
  let quiet = 0;
  for (let f = from; f < to; f++) if (vad.db[f]! < vad.thresholdDb) quiet++;
  return quiet / (to - from);
}
