import { OggWriter } from "./ogg.ts";

/**
 * libopus compiled to wasm (the `opus.wasm` that ships in the MIT-licensed @evan/opus package; libopus itself is
 * BSD-3-Clause). We instantiate it ourselves from a compiled module so the same code runs on Node and on
 * Workers, where the module comes from a wasm import instead of the filesystem.
 */
interface OpusExports {
  memory: WebAssembly.Memory;
  malloc(size: number): number;
  free(ptr: number): void;
  opus_encoder_get_size(channels: number): number;
  opus_encoder_init(ptr: number, rate: number, channels: number, application: number): number;
  opus_encode(ptr: number, pcm: number, frameSize: number, out: number, maxBytes: number): number;
  opus_encoder_ctl_set(ptr: number, request: number, value: number): number;
  opus_encoder_ctl_get(ptr: number, request: number): number;
  opus_decoder_get_size(channels: number): number;
  opus_decoder_init(ptr: number, rate: number, channels: number): number;
  opus_decode(ptr: number, data: number, len: number, pcm: number, frameSize: number, fec: number): number;
  _initialize?: () => void;
}

const OPUS_APPLICATION_AUDIO = 2049;
const OPUS_SET_BITRATE = 4002;
const OPUS_SET_SIGNAL = 4024;
const OPUS_SIGNAL_VOICE = 3001;
const OPUS_GET_LOOKAHEAD = 4027;
const OPUS_SET_COMPLEXITY = 4010;
/** 5 of 10: about half the CPU of the default for speech at 24 kHz, which matters on Workers' CPU-time billing. */
const COMPLEXITY = 5;
const MAX_PACKET = 4000;

function instantiate(module: WebAssembly.Module): OpusExports {
  let exports: OpusExports | null = null;
  const instance = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: {
      fd_seek: () => 0, fd_write: () => 0, fd_close: () => 0,
      proc_exit: (code: number) => {
        throw new Error(`libopus called proc_exit(${code})`);
      },
    },
    env: { emscripten_notify_memory_growth: () => undefined },
  });
  exports = instance.exports as unknown as OpusExports;
  exports._initialize?.();
  return exports;
}

const check = (code: number, what: string) => {
  if (code < 0) throw new Error(`libopus ${what} failed with error ${code}`);
  return code;
};

/** Raw Opus packets from mono Int16 PCM, one per 20 ms frame. */
export class OpusPacketEncoder {
  private readonly wasm: OpusExports;
  private readonly state: number;
  private readonly pcmPtr: number;
  private readonly outPtr: number;
  readonly frameSize: number;
  /** Encoder delay in samples at the input rate. */
  readonly lookahead: number;

  readonly sampleRate: number;

  constructor(module: WebAssembly.Module, sampleRate: number, bitrate: number) {
    this.sampleRate = sampleRate;
    this.wasm = instantiate(module);
    this.frameSize = sampleRate / 50;
    this.state = this.wasm.malloc(this.wasm.opus_encoder_get_size(1));
    check(this.wasm.opus_encoder_init(this.state, sampleRate, 1, OPUS_APPLICATION_AUDIO), "encoder_init");
    check(this.wasm.opus_encoder_ctl_set(this.state, OPUS_SET_BITRATE, bitrate), "set bitrate");
    check(this.wasm.opus_encoder_ctl_set(this.state, OPUS_SET_SIGNAL, OPUS_SIGNAL_VOICE), "set signal");
    check(this.wasm.opus_encoder_ctl_set(this.state, OPUS_SET_COMPLEXITY, COMPLEXITY), "set complexity");
    this.lookahead = this.wasm.opus_encoder_ctl_get(this.state, OPUS_GET_LOOKAHEAD);
    this.pcmPtr = this.wasm.malloc(this.frameSize * 2);
    this.outPtr = this.wasm.malloc(MAX_PACKET);
  }

  /** Encodes exactly `frameSize` samples. */
  encodeFrame(frame: Int16Array): Uint8Array {
    if (frame.length !== this.frameSize) throw new RangeError(`expected ${this.frameSize} samples, got ${frame.length}`);
    new Int16Array(this.wasm.memory.buffer, this.pcmPtr, this.frameSize).set(frame);
    const bytes = check(this.wasm.opus_encode(this.state, this.pcmPtr, this.frameSize, this.outPtr, MAX_PACKET), "encode");
    return new Uint8Array(this.wasm.memory.buffer, this.outPtr, bytes).slice();
  }

  dispose(): void {
    this.wasm.free(this.outPtr);
    this.wasm.free(this.pcmPtr);
    this.wasm.free(this.state);
  }
}

/** libopus decoder, used by the tests to check the round trip without ffmpeg. */
export class OpusPacketDecoder {
  private readonly wasm: OpusExports;
  private readonly state: number;
  private readonly inPtr: number;
  private readonly pcmPtr: number;

  readonly sampleRate: number;

  constructor(module: WebAssembly.Module, sampleRate: number) {
    this.sampleRate = sampleRate;
    this.wasm = instantiate(module);
    this.state = this.wasm.malloc(this.wasm.opus_decoder_get_size(1));
    check(this.wasm.opus_decoder_init(this.state, sampleRate, 1), "decoder_init");
    this.inPtr = this.wasm.malloc(MAX_PACKET);
    this.pcmPtr = this.wasm.malloc(5760 * 2);
  }

  decode(packet: Uint8Array): Int16Array {
    new Uint8Array(this.wasm.memory.buffer, this.inPtr, packet.length).set(packet);
    const samples = check(this.wasm.opus_decode(this.state, this.inPtr, packet.length, this.pcmPtr, 5760, 0), "decode");
    return new Int16Array(this.wasm.memory.buffer, this.pcmPtr, samples).slice();
  }
}

/** OpusHead (RFC 7845 §5.1). Pre-skip is counted at 48 kHz. */
export function opusHead(preSkip48k: number, inputSampleRate: number): Uint8Array {
  const head = new Uint8Array(19);
  const view = new DataView(head.buffer);
  head.set([...("OpusHead")].map((c) => c.charCodeAt(0)), 0);
  head[8] = 1; // version
  head[9] = 1; // channels
  view.setUint16(10, preSkip48k, true);
  view.setUint32(12, inputSampleRate, true);
  view.setInt16(16, 0, true); // output gain
  head[18] = 0; // mapping family 0: mono/stereo
  return head;
}

/** OpusTags (RFC 7845 §5.2) with a vendor string and no comments. */
export function opusTags(vendor: string): Uint8Array {
  const vendorBytes = new TextEncoder().encode(vendor);
  const tags = new Uint8Array(8 + 4 + vendorBytes.length + 4);
  const view = new DataView(tags.buffer);
  tags.set([...("OpusTags")].map((c) => c.charCodeAt(0)), 0);
  view.setUint32(8, vendorBytes.length, true);
  tags.set(vendorBytes, 12);
  view.setUint32(12 + vendorBytes.length, 0, true);
  return tags;
}

/**
 * Ogg Opus from 24 kHz mono PCM, page by page. `write()` returns finished pages (one per ~1 s of audio, so a
 * streamed response starts quickly); `end()` pads the last frame, flushes the encoder delay and marks EOS with a
 * granule position that trims the padding (RFC 7845 §4.4).
 */
export class OggOpusEncoder {
  private readonly packets: OpusPacketEncoder;
  private readonly ogg: OggWriter;
  private readonly carry: Int16Array;
  private carryLength = 0;
  private headerSent = false;
  private inputSamples = 0;
  private encodedSamples = 0;
  private framesInPage = 0;
  private readonly preSkip48k: number;
  private readonly ratio: number;

  readonly sampleRate: number;

  constructor(module: WebAssembly.Module, sampleRate: number, bitrate: number, serial = 0x5b1d9e) {
    this.sampleRate = sampleRate;
    this.packets = new OpusPacketEncoder(module, sampleRate, bitrate);
    this.ogg = new OggWriter(serial);
    this.carry = new Int16Array(this.packets.frameSize);
    this.ratio = 48_000 / sampleRate;
    this.preSkip48k = this.packets.lookahead * this.ratio;
  }

  write(pcm: Int16Array): Uint8Array[] {
    const pages = this.header();
    this.inputSamples += pcm.length;
    let offset = 0;
    const frameSize = this.packets.frameSize;
    while (offset < pcm.length) {
      const take = Math.min(frameSize - this.carryLength, pcm.length - offset);
      this.carry.set(pcm.subarray(offset, offset + take), this.carryLength);
      this.carryLength += take;
      offset += take;
      if (this.carryLength === frameSize) {
        pages.push(...this.frame(this.carry));
        this.carryLength = 0;
      }
    }
    if (this.framesInPage >= 50) pages.push(...this.flushPage(false));
    return pages;
  }

  end(): Uint8Array[] {
    const pages = this.header();
    const frameSize = this.packets.frameSize;
    // Pad the partial frame, then add silence until the encoder delay is covered too.
    const needed = this.inputSamples + this.packets.lookahead;
    if (this.carryLength > 0) {
      this.carry.fill(0, this.carryLength);
      pages.push(...this.frame(this.carry));
      this.carryLength = 0;
    }
    const silence = new Int16Array(frameSize);
    while (this.encodedSamples < needed) pages.push(...this.frame(silence));
    pages.push(...this.flushPage(true));
    this.packets.dispose();
    return pages;
  }

  private header(): Uint8Array[] {
    if (this.headerSent) return [];
    this.headerSent = true;
    this.ogg.packet(opusHead(this.preSkip48k, this.sampleRate));
    const pages = this.ogg.flush(0n);
    this.ogg.packet(opusTags("speech-bridge (libopus)"));
    pages.push(...this.ogg.flush(0n));
    return pages;
  }

  private frame(samples: Int16Array): Uint8Array[] {
    const packet = this.packets.encodeFrame(samples);
    const pages: Uint8Array[] = [];
    const laces = Math.floor(packet.length / 255) + 1;
    if (this.ogg.queuedSegments + laces > 255) pages.push(...this.flushPage(false));
    pages.push(...this.ogg.packet(packet));
    this.encodedSamples += samples.length;
    this.framesInPage++;
    return pages;
  }

  private flushPage(eos: boolean): Uint8Array[] {
    this.framesInPage = 0;
    // Granule = 48 kHz samples decodable up to the end of this page (pre-skip included). The last page carries
    // pre-skip + real input length, which is shorter than what was encoded, so players drop the padding.
    const end = eos ? this.preSkip48k + this.inputSamples * this.ratio : this.encodedSamples * this.ratio;
    const granule = BigInt(Math.round(end));
    return this.ogg.flush(granule, eos);
  }
}
