import { createEncoder as createWasmEncoder } from "wasm-media-encoders";
import type { ResponseFormat } from "../schema.ts";
import { FlacEncoder, flacHeader } from "./flac.ts";
import { OggOpusEncoder } from "./opus.ts";
import { pcmToBytes, wavHeader } from "./wav.ts";

/** Content types the old endpoint sent per response_format. */
export const CONTENT_TYPES: Record<ResponseFormat, string> = {
  mp3: "audio/mpeg", opus: "audio/opus", aac: "audio/aac", flac: "audio/flac", wav: "audio/wav", pcm: "audio/pcm",
};

export interface AudioEncoder {
  readonly contentType: string;
  write(pcm: Int16Array): void;
  /** Flushes the tail; resolves after the last byte went to the sink. */
  end(): Promise<void>;
  /** Stops early (client gone); no more output. */
  abort(): void;
}

export interface EncoderOptions {
  format: ResponseFormat;
  sampleRate: number;
  /** The whole file is produced at end(), so WAV and FLAC headers carry exact sizes. */
  buffered: boolean;
  mp3Bitrate: number;
  opusBitrate: number;
  sink(bytes: Uint8Array): void;
}

/** Compiled wasm modules, loaded the way the platform loads them (fs on Node, wasm imports on Workers). */
export interface WasmModules {
  opus?: () => Promise<WebAssembly.Module>;
  mp3?: () => Promise<WebAssembly.Module>;
}

/** A platform encoder for formats the portable set can't do (AAC through ffmpeg on Node). */
export type ExternalEncoderFactory = (options: EncoderOptions) => AudioEncoder | null;

export interface EncoderPlatform {
  wasm: WasmModules;
  external?: ExternalEncoderFactory | undefined;
  /** Formats `external` can produce. */
  externalFormats?: ReadonlySet<ResponseFormat> | undefined;
}

export function formatAvailable(format: ResponseFormat, platform: EncoderPlatform): boolean {
  switch (format) {
    case "wav":
    case "pcm":
    case "flac":
      return true;
    case "mp3":
      return Boolean(platform.wasm.mp3) || Boolean(platform.externalFormats?.has("mp3"));
    case "opus":
      return Boolean(platform.wasm.opus) || Boolean(platform.externalFormats?.has("opus"));
    case "aac":
      return Boolean(platform.externalFormats?.has("aac"));
  }
}

const MP3_BITRATES = [8, 16, 24, 32, 40, 48, 64, 80, 96, 112, 128, 160] as const; // MPEG-2 Layer III at 24 kHz

export async function createAudioEncoder(options: EncoderOptions, platform: EncoderPlatform): Promise<AudioEncoder> {
  const { format, sampleRate, buffered, sink } = options;
  const contentType = CONTENT_TYPES[format];
  let aborted = false;
  const emit = (bytes: Uint8Array) => {
    if (!aborted && bytes.length > 0) sink(bytes);
  };
  const base = { contentType, abort: () => { aborted = true; } };

  if (format === "pcm") {
    return { ...base, write: (pcm) => emit(pcmToBytes(pcm)), end: async () => {} };
  }

  if (format === "wav") {
    if (!buffered) {
      let started = false;
      return {
        ...base,
        write: (pcm) => {
          if (!started) {
            started = true;
            emit(wavHeader(sampleRate, null));
          }
          emit(pcmToBytes(pcm));
        },
        end: async () => {
          if (!started) emit(wavHeader(sampleRate, null));
        },
      };
    }
    const parts: Uint8Array[] = [];
    let bytes = 0;
    return {
      ...base,
      write: (pcm) => {
        const part = pcmToBytes(pcm);
        parts.push(part);
        bytes += part.length;
      },
      end: async () => {
        emit(wavHeader(sampleRate, bytes));
        for (const part of parts) emit(part);
      },
    };
  }

  if (format === "flac") {
    const flac = new FlacEncoder(sampleRate);
    if (!buffered) {
      let started = false;
      const start = () => {
        if (started) return;
        started = true;
        emit(flacHeader({ sampleRate, totalSamples: 0, minFrameBytes: 0, maxFrameBytes: 0 }));
      };
      return {
        ...base,
        write: (pcm) => {
          start();
          for (const frame of flac.write(pcm)) emit(frame);
        },
        end: async () => {
          start();
          for (const frame of flac.end()) emit(frame);
        },
      };
    }
    const frames: Uint8Array[] = [];
    return {
      ...base,
      write: (pcm) => frames.push(...flac.write(pcm)),
      end: async () => {
        frames.push(...flac.end());
        const single = frames.length === 1 ? flac.totalSamples : undefined;
        emit(flacHeader({
          sampleRate, totalSamples: flac.totalSamples, minFrameBytes: flac.minFrameBytes,
          maxFrameBytes: flac.maxFrameBytes, ...(single === undefined ? {} : { blockSize: single }),
        }));
        for (const frame of frames) emit(frame);
      },
    };
  }

  if (format === "opus" && platform.wasm.opus) {
    const opus = new OggOpusEncoder(await platform.wasm.opus(), sampleRate, options.opusBitrate);
    return {
      ...base,
      write: (pcm) => {
        for (const page of opus.write(pcm)) emit(page);
      },
      end: async () => {
        for (const page of opus.end()) emit(page);
      },
    };
  }

  if (format === "mp3" && platform.wasm.mp3) {
    const bitrate = MP3_BITRATES.reduce((best, b) =>
      Math.abs(b - options.mp3Bitrate) < Math.abs(best - options.mp3Bitrate) ? b : best);
    const mp3 = await createWasmEncoder("audio/mpeg", await platform.wasm.mp3());
    mp3.configure({ sampleRate, channels: 1, bitrate });
    const toFloat = (pcm: Int16Array) => {
      const f = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) f[i] = pcm[i]! / 32768;
      return f;
    };
    return {
      ...base,
      // The returned view belongs to the encoder and is reused; copy before handing it on.
      write: (pcm) => emit(mp3.encode([toFloat(pcm)]).slice()),
      end: async () => emit(mp3.finalize().slice()),
    };
  }

  const external = platform.externalFormats?.has(format) ? platform.external?.(options) : null;
  if (external) return external;
  throw new Error(`no encoder for ${format} on this platform`);
}
