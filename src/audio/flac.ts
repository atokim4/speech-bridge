import { BitWriter } from "./bits.ts";
import { crc16, crc8 } from "./crc.ts";

/**
 * A small FLAC encoder for 16-bit mono: per block it picks the cheapest of CONSTANT, VERBATIM and the FIXED
 * predictors of order 0..4, with partitioned Rice coding (partition order 0..8). No LPC, so files are a few
 * percent larger than `flac -5`, but every frame is plain spec-compliant FLAC (RFC 9639).
 */
export const FLAC_BLOCK_SIZE = 4096;
const MAX_PARTITION_ORDER = 8;
const MAX_RICE_PARAM = 14; // 4-bit parameters; 15 is the escape code

export interface FlacStreamInfo {
  sampleRate: number;
  /** 0 = unknown (streamed). */
  totalSamples: number;
  /** 0 = unknown. */
  minFrameBytes: number;
  maxFrameBytes: number;
  /** Set when the whole stream is one short block, so min/max block size stay truthful. */
  blockSize?: number;
}

/** "fLaC" + a last-block STREAMINFO. MD5 is left as zeros, which the spec defines as "not computed". */
export function flacHeader(info: FlacStreamInfo): Uint8Array {
  const w = new BitWriter(64);
  for (const c of "fLaC") w.write(c.charCodeAt(0), 8);
  w.write(1, 1); // last metadata block
  w.write(0, 7); // STREAMINFO
  w.write(34, 24);
  w.write(info.blockSize ?? FLAC_BLOCK_SIZE, 16);
  w.write(info.blockSize ?? FLAC_BLOCK_SIZE, 16);
  w.write(info.minFrameBytes, 24);
  w.write(info.maxFrameBytes, 24);
  w.write(info.sampleRate, 20);
  w.write(0, 3); // channels - 1
  w.write(15, 5); // bits per sample - 1
  w.write(Math.floor(info.totalSamples / 2 ** 32) & 0xf, 4);
  w.write(info.totalSamples >>> 0, 32);
  for (let i = 0; i < 16; i++) w.write(0, 8);
  w.alignToByte();
  return w.view().slice();
}

const SAMPLE_RATE_CODES: Record<number, number> = {
  88200: 1, 176400: 2, 192000: 3, 8000: 4, 16000: 5, 22050: 6, 24000: 7, 32000: 8, 44100: 9, 48000: 10, 96000: 11,
};

/** FLAC's UTF-8-like coding of the frame number. */
function writeCodedNumber(w: BitWriter, n: number): void {
  if (n < 0x80) return w.write(n, 8);
  const bytes: number[] = [];
  let value = n;
  let limit = 0x3f;
  while (value > limit) {
    bytes.unshift(0x80 | (value & 0x3f));
    value = Math.floor(value / 64);
    limit >>= 1;
  }
  const lead = (0xff << (7 - bytes.length)) & 0xff;
  w.write(lead | value, 8);
  for (const b of bytes) w.write(b, 8);
}

const zigzag = (r: number) => (r >= 0 ? 2 * r : -2 * r - 1);

/**
 * Rice parameter and estimated bits for a partition from the sum of its zigzagged residuals, the way libFLAC
 * does it: bits(k) ~= n * (k + 1) + (sum >> k). Exact enough to rank choices, and one pass instead of one per k.
 */
function riceFromSum(sum: number, n: number): { k: number; bits: number } {
  if (n <= 0) return { k: 0, bits: 0 };
  let best = { k: 0, bits: n + sum };
  for (let k = 1; k <= MAX_RICE_PARAM; k++) {
    const bits = n * (k + 1) + Math.floor(sum / 2 ** k);
    if (bits < best.bits) best = { k, bits };
    else if (bits > best.bits) break; // convex in k
  }
  return best;
}

interface ResidualPlan {
  order: number;
  partitionOrder: number;
  params: number[];
  bits: number;
}

/**
 * Cheapest partition order and per-partition Rice parameters for a residual of `blockSize - order` values.
 * Sums are taken once at the finest partition order and merged pairwise for the coarser ones.
 */
function planResidual(residual: Int32Array, blockSize: number, order: number): ResidualPlan {
  let maxOrder = 0;
  while (maxOrder < MAX_PARTITION_ORDER && blockSize % (1 << (maxOrder + 1)) === 0 && (blockSize >> (maxOrder + 1)) > order) {
    maxOrder++;
  }
  let sums = new Float64Array(1 << maxOrder);
  const finest = blockSize >> maxOrder;
  for (let i = 0; i < residual.length; i++) sums[Math.floor((i + order) / finest)]! += zigzag(residual[i]!);
  let best: ResidualPlan | null = null;
  for (let p = maxOrder; p >= 0; p--) {
    const partSize = blockSize >> p;
    const params: number[] = [];
    let bits = 2 + 4;
    for (let part = 0; part < 1 << p; part++) {
      const { k, bits: partBits } = riceFromSum(sums[part]!, part === 0 ? partSize - order : partSize);
      params.push(k);
      bits += 4 + partBits;
    }
    if (!best || bits < best.bits) best = { order, partitionOrder: p, params, bits };
    if (p > 0) {
      const merged = new Float64Array(1 << (p - 1));
      for (let i = 0; i < merged.length; i++) merged[i] = sums[2 * i]! + sums[2 * i + 1]!;
      sums = merged;
    }
  }
  return best!;
}

function fixedResidual(samples: Int16Array, order: number): Int32Array {
  const n = samples.length;
  const out = new Int32Array(Math.max(0, n - order));
  const s = samples;
  for (let i = order; i < n; i++) {
    let r: number;
    switch (order) {
      case 0: r = s[i]!; break;
      case 1: r = s[i]! - s[i - 1]!; break;
      case 2: r = s[i]! - 2 * s[i - 1]! + s[i - 2]!; break;
      case 3: r = s[i]! - 3 * s[i - 1]! + 3 * s[i - 2]! - s[i - 3]!; break;
      default: r = s[i]! - 4 * s[i - 1]! + 6 * s[i - 2]! - 4 * s[i - 3]! + s[i - 4]!;
    }
    out[i - order] = r;
  }
  return out;
}

/** Encodes one block (1..65535 samples) as a complete FLAC frame. */
export function encodeFlacFrame(samples: Int16Array, frameNumber: number, sampleRate: number): Uint8Array {
  const blockSize = samples.length;
  if (blockSize < 1 || blockSize > 65535) throw new RangeError(`block size ${blockSize} out of range`);
  const w = new BitWriter(blockSize * 2 + 64);
  w.write(0b11111111111110, 14);
  w.write(0, 1); // reserved
  w.write(0, 1); // fixed block size stream
  const sizeCode = blockSize === FLAC_BLOCK_SIZE ? 12 : blockSize <= 256 ? 6 : 7;
  w.write(sizeCode, 4);
  const rateCode = SAMPLE_RATE_CODES[sampleRate];
  w.write(rateCode ?? 0, 4); // 0 = take it from STREAMINFO
  w.write(0, 4); // mono
  w.write(0b100, 3); // 16 bits per sample
  w.write(0, 1);
  writeCodedNumber(w, frameNumber);
  if (sizeCode === 6) w.write(blockSize - 1, 8);
  else if (sizeCode === 7) w.write(blockSize - 1, 16);
  w.write(crc8(w.view()), 8);

  // Subframe: pick the cheapest coding.
  const first = samples[0]!;
  if (samples.every((v) => v === first)) {
    w.write(0, 1);
    w.write(0b000000, 6);
    w.write(0, 1);
    w.write(first & 0xffff, 16);
  } else {
    let plan: ResidualPlan | null = null;
    let planResidualValues: Int32Array | null = null;
    for (let order = 0; order <= 4 && order < blockSize; order++) {
      const residual = fixedResidual(samples, order);
      const candidate = planResidual(residual, blockSize, order);
      const total = candidate.bits + order * 16;
      if (!plan || total < plan.bits + plan.order * 16) {
        plan = candidate;
        planResidualValues = residual;
      }
    }
    const verbatimBits = blockSize * 16;
    if (!plan || plan.bits + plan.order * 16 >= verbatimBits) {
      w.write(0, 1);
      w.write(0b000001, 6);
      w.write(0, 1);
      for (const v of samples) w.write(v & 0xffff, 16);
    } else {
      w.write(0, 1);
      w.write(0b001000 | plan.order, 6);
      w.write(0, 1);
      for (let i = 0; i < plan.order; i++) w.write(samples[i]! & 0xffff, 16);
      w.write(0b00, 2); // Rice, 4-bit parameters
      w.write(plan.partitionOrder, 4);
      const residual = planResidualValues!;
      const partSize = blockSize >> plan.partitionOrder;
      let pos = 0;
      for (let part = 0; part < plan.params.length; part++) {
        const k = plan.params[part]!;
        w.write(k, 4);
        const count = part === 0 ? partSize - plan.order : partSize;
        for (let i = pos; i < pos + count; i++) {
          const u = zigzag(residual[i]!);
          w.unary(u >>> k);
          if (k > 0) w.write(u & ((1 << k) - 1), k);
        }
        pos += count;
      }
    }
  }
  w.alignToByte();
  w.write(crc16(w.view()), 16);
  return w.view().slice();
}

/** Block-by-block FLAC encoding with a carry buffer for partial blocks. */
export class FlacEncoder {
  private pending = new Int16Array(FLAC_BLOCK_SIZE);
  private pendingLength = 0;
  private frameNumber = 0;
  totalSamples = 0;
  minFrameBytes = 0;
  maxFrameBytes = 0;

  readonly sampleRate: number;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
  }

  /** Returns the frames that became complete. */
  write(pcm: Int16Array): Uint8Array[] {
    const frames: Uint8Array[] = [];
    let offset = 0;
    while (offset < pcm.length) {
      const take = Math.min(FLAC_BLOCK_SIZE - this.pendingLength, pcm.length - offset);
      this.pending.set(pcm.subarray(offset, offset + take), this.pendingLength);
      this.pendingLength += take;
      offset += take;
      if (this.pendingLength === FLAC_BLOCK_SIZE) frames.push(this.emit());
    }
    return frames;
  }

  /** The last, shorter frame (if any). */
  end(): Uint8Array[] {
    return this.pendingLength > 0 ? [this.emit()] : [];
  }

  private emit(): Uint8Array {
    const block = this.pending.slice(0, this.pendingLength);
    const frame = encodeFlacFrame(block, this.frameNumber++, this.sampleRate);
    this.totalSamples += block.length;
    this.minFrameBytes = this.minFrameBytes === 0 ? frame.length : Math.min(this.minFrameBytes, frame.length);
    this.maxFrameBytes = Math.max(this.maxFrameBytes, frame.length);
    this.pendingLength = 0;
    return frame;
  }
}
