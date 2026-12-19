/** Mono float PCM in [-1, 1] at a known rate: the one shape every transcription step works on. */
export interface Pcm {
  samples: Float32Array;
  sampleRate: number;
}

/** The rate the bridge analyses and uploads at (what speech models resample to anyway). */
export const ANALYSIS_RATE = 16_000;

export const durationOf = (pcm: Pcm) => pcm.samples.length / pcm.sampleRate;

/** Linear-interpolation resampler after a short box pre-filter when downsampling. Good enough for speech at 16 kHz. */
export function resample(pcm: Pcm, rate: number): Pcm {
  if (pcm.sampleRate === rate) return pcm;
  let input = pcm.samples;
  const ratio = pcm.sampleRate / rate;
  if (ratio > 1.5) {
    // crude anti-alias: moving average over ~ratio samples
    const width = Math.floor(ratio);
    const filtered = new Float32Array(input.length);
    let acc = 0;
    for (let i = 0; i < input.length; i++) {
      acc += input[i]!;
      if (i >= width) acc -= input[i - width]!;
      filtered[i] = acc / Math.min(i + 1, width);
    }
    input = filtered;
  }
  const length = Math.floor(input.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const pos = i * ratio;
    const k = Math.floor(pos);
    const frac = pos - k;
    const a = input[k] ?? 0;
    const b = input[k + 1] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return { samples: out, sampleRate: rate };
}

/** A slice by time, clamped to the buffer. */
export function slice(pcm: Pcm, startSec: number, endSec: number): Pcm {
  const from = Math.max(0, Math.floor(startSec * pcm.sampleRate));
  const to = Math.min(pcm.samples.length, Math.ceil(endSec * pcm.sampleRate));
  return { samples: pcm.samples.subarray(from, Math.max(from, to)), sampleRate: pcm.sampleRate };
}

/** 16-bit mono WAV bytes, the upload format for every clip. */
export function encodeWav16(pcm: Pcm): Uint8Array<ArrayBuffer> {
  const n = pcm.samples.length;
  const out = new Uint8Array(44 + n * 2);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + n * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, pcm.sampleRate, true);
  view.setUint32(28, pcm.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, pcm.samples[i]!));
    view.setInt16(44 + 2 * i, Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), true);
  }
  return out;
}

export class UnsupportedAudioError extends Error {}

/**
 * Pure-TS WAV reader: PCM 8/16/24/32-bit and IEEE float 32/64, any channel count (averaged to mono),
 * WAVE_FORMAT_EXTENSIBLE included. Throws UnsupportedAudioError for anything else so the caller can try ffmpeg.
 */
export function decodeWav(bytes: Uint8Array): Pcm {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new UnsupportedAudioError("not a RIFF/WAVE file");
  let offset = 12;
  let format: { code: number; channels: number; rate: number; bits: number; align: number } | null = null;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    let size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      let code = view.getUint16(body, true);
      if (code === 0xfffe && size >= 26) code = view.getUint16(body + 24, true); // extensible: subformat GUID
      format = {
        code, channels: view.getUint16(body + 2, true), rate: view.getUint32(body + 4, true),
        align: view.getUint16(body + 12, true), bits: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      if (!format) throw new UnsupportedAudioError("WAV data chunk before fmt chunk");
      // Streams written with unknown length carry 0 or 0xFFFFFFFF: read to the end of the file.
      if (size === 0 || size === 0xffffffff || body + size > bytes.length) size = bytes.length - body;
      return { samples: readFrames(view, body, size, format), sampleRate: format.rate };
    }
    offset = body + size + (size & 1);
  }
  throw new UnsupportedAudioError("WAV file has no data chunk");
}

function readFrames(view: DataView, start: number, size: number,
  f: { code: number; channels: number; rate: number; bits: number; align: number }): Float32Array {
  const isFloat = f.code === 3;
  if (!(f.code === 1 || isFloat) || f.channels < 1 || !f.rate) {
    throw new UnsupportedAudioError(`WAV format code ${f.code} is not PCM or float`);
  }
  const bytesPer = f.bits / 8;
  if (isFloat ? !(f.bits === 32 || f.bits === 64) : ![8, 16, 24, 32].includes(f.bits)) {
    throw new UnsupportedAudioError(`WAV with ${f.bits}-bit samples is not supported`);
  }
  const align = f.align || bytesPer * f.channels;
  const frames = Math.floor(size / align);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let ch = 0; ch < f.channels; ch++) {
      const p = start + i * align + ch * bytesPer;
      let v: number;
      if (isFloat) v = f.bits === 32 ? view.getFloat32(p, true) : view.getFloat64(p, true);
      else if (f.bits === 8) v = (view.getUint8(p) - 128) / 128;
      else if (f.bits === 16) v = view.getInt16(p, true) / 32768;
      else if (f.bits === 24) v = (((view.getUint8(p + 2) << 24) | (view.getUint8(p + 1) << 16) | (view.getUint8(p) << 8)) >> 8) / 8388608;
      else v = view.getInt32(p, true) / 2147483648;
      sum += v;
    }
    out[i] = sum / f.channels;
  }
  return out;
}
