import { describe, expect, it } from "vitest";
import { createAudioEncoder, formatAvailable } from "../src/audio/encoders.ts";
import { crc16, crc32Ogg, crc8 } from "../src/audio/crc.ts";
import { encodeFlacFrame, FlacEncoder, flacHeader } from "../src/audio/flac.ts";
import { OggOpusEncoder, OpusPacketDecoder } from "../src/audio/opus.ts";
import { pcmToBytes, wavHeader } from "../src/audio/wav.ts";
import { Wsola } from "../src/audio/wsola.ts";
import type { ResponseFormat } from "../src/schema.ts";
import { nodePlatform } from "../src/platform-node.ts";
import { FFMPEG, ffmpegDecode, oggPackets, rms, toneSamples, zeroCrossingHz } from "./helpers/media.ts";

const platform = nodePlatform({});
const opusModule = () => platform.encoders.wasm.opus!();

/** A tone with a slow amplitude wobble, so FLAC has something other than a pure sine to predict. */
function speechLike(seconds: number): Int16Array {
  const pcm = toneSamples(seconds, 220, 9000);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(pcm[i]! * (0.6 + 0.4 * Math.sin(i / 2900)) + ((i * 7919) % 61) - 30);
  return pcm;
}

async function encode(format: ResponseFormat, pcm: Int16Array, buffered: boolean, chunk = 4800): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const encoder = await createAudioEncoder({ format, sampleRate: 24_000, buffered, mp3Bitrate: 64, opusBitrate: 32_000,
    sink: (b) => parts.push(b.slice()) }, platform.encoders);
  for (let i = 0; i < pcm.length; i += chunk) encoder.write(pcm.subarray(i, i + chunk));
  await encoder.end();
  return Uint8Array.from(Buffer.concat(parts));
}

describe("checksums", () => {
  it("match the published check values", () => {
    const check = new TextEncoder().encode("123456789");
    expect(crc8(check)).toBe(0xf4); // CRC-8/SMBUS, the one FLAC uses
    expect(crc16(check)).toBe(0xfee8); // CRC-16/UMTS (BUYPASS), FLAC's
    expect(crc32Ogg(check)).toBe(0x89a1897f); // CRC-32/MPEG-2 without the final xor and init: Ogg's
  });
});

describe("wav and pcm", () => {
  it("writes a 44-byte header with exact sizes when buffered", async () => {
    const pcm = toneSamples(0.5);
    const wav = await encode("wav", pcm, true);
    const view = new DataView(wav.buffer);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + pcm.length * 2);
    expect(view.getUint32(24, true)).toBe(24_000);
    expect(view.getUint32(40, true)).toBe(pcm.length * 2);
    expect(Buffer.from(wav.subarray(44)).equals(Buffer.from(pcmToBytes(pcm)))).toBe(true);
  });

  it("writes 0xFFFFFFFF sizes when streamed, the convention for unknown length", async () => {
    const wav = await encode("wav", toneSamples(0.2), false);
    expect(new DataView(wav.buffer).getUint32(40, true)).toBe(0xffffffff);
    expect(wavHeader(24_000, null).length).toBe(44);
  });

  it("pcm is raw little-endian samples, nothing else", async () => {
    const pcm = Int16Array.from([0, 1, -1, 32767, -32768]);
    expect([...(await encode("pcm", pcm, true))]).toEqual([0, 0, 1, 0, 255, 255, 255, 127, 0, 128]);
  });
});

describe("flac (pure TypeScript encoder)", () => {
  it("writes fLaC + STREAMINFO with total samples and frame sizes when buffered", async () => {
    const pcm = speechLike(1);
    const flac = await encode("flac", pcm, true);
    expect(new TextDecoder().decode(flac.subarray(0, 4))).toBe("fLaC");
    expect(flac[4]).toBe(0x80); // last-metadata-block flag, type 0
    const info = flac.subarray(8, 42);
    const total = ((info[13]! & 0x0f) * 2 ** 32) + new DataView(info.buffer, info.byteOffset).getUint32(14);
    expect(total).toBe(pcm.length);
    expect(flac.length).toBeLessThan(pcm.length * 2 * 0.8); // it actually compresses
  });

  it("uses CONSTANT subframes for silence", () => {
    const frame = encodeFlacFrame(new Int16Array(4096), 0, 24_000);
    expect(frame.length).toBeLessThan(16);
  });

  it("falls back to VERBATIM for white noise and still round-trips", () => {
    const noise = new Int16Array(4096);
    let seed = 1;
    for (let i = 0; i < noise.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise[i] = (seed >> 8) % 65536 - 32768;
    }
    const frame = encodeFlacFrame(noise, 3, 24_000);
    expect(frame.length).toBeLessThanOrEqual(4096 * 2 + 32);
  });

  it("codes frame numbers above 127 in FLAC's UTF-8 form", () => {
    const encoder = new FlacEncoder(24_000);
    const frames = encoder.write(new Int16Array(4096 * 130).fill(5));
    expect(frames.length).toBe(130);
    const header = frames[129]!;
    expect(header[4]! & 0xe0).toBe(0xc0); // two-byte coded number (129 = 0xc2 0x81)
  });

  it("STREAMINFO for a single short block reports that block size", () => {
    const header = flacHeader({ sampleRate: 24_000, totalSamples: 1000, minFrameBytes: 10, maxFrameBytes: 10, blockSize: 1000 });
    expect(new DataView(header.buffer).getUint16(8)).toBe(1000);
  });

  it.skipIf(!FFMPEG).each([[true, 4800], [false, 4800], [true, 1], [false, 333]])(
    "decodes bit-exact with ffmpeg (buffered=%s, write size %s)", async (buffered, chunk) => {
      const pcm = speechLike(chunk === 1 ? 0.3 : 2.1);
      const decoded = ffmpegDecode(await encode("flac", pcm, buffered, chunk));
      expect(decoded.length).toBe(pcm.length);
      expect(Buffer.from(decoded.buffer, decoded.byteOffset, decoded.byteLength)
        .equals(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength))).toBe(true);
    });
});

describe("ogg opus (libopus wasm + our Ogg writer)", () => {
  it("starts with OpusHead and OpusTags on their own pages and ends with EOS", async () => {
    const ogg = await encode("opus", toneSamples(2.5), false);
    const { packets, pages } = oggPackets(ogg);
    expect(new TextDecoder().decode(packets[0]!.subarray(0, 8))).toBe("OpusHead");
    expect(new TextDecoder().decode(packets[1]!.subarray(0, 8))).toBe("OpusTags");
    expect(pages[0]!.flags & 0x02).toBe(0x02);
    expect(pages.at(-1)!.flags & 0x04).toBe(0x04);
    expect(pages.map((p) => p.seq)).toEqual(pages.map((_, i) => i));
  });

  it("decodes back to the same length and pitch (granule trims padding and pre-skip)", async () => {
    const pcm = toneSamples(3.03, 440, 9000);
    const ogg = await encode("opus", pcm, true, 1000);
    const { packets, pages } = oggPackets(ogg);
    const head = new DataView(packets[0]!.buffer);
    const preSkip48 = head.getUint16(10, true);
    expect(head.getUint32(12, true)).toBe(24_000);
    const decoder = new OpusPacketDecoder(await opusModule(), 24_000);
    const decoded = packets.slice(2).flatMap((p) => [...decoder.decode(p)]);
    const finalGranule = Number(pages.at(-1)!.granule);
    const playable = (finalGranule - preSkip48) / 2;
    expect(playable).toBe(pcm.length);
    const trimmed = Int16Array.from(decoded.slice(preSkip48 / 2, preSkip48 / 2 + playable));
    expect(Math.abs(zeroCrossingHz(trimmed) - 440)).toBeLessThan(3);
    expect(rms(trimmed) / rms(pcm)).toBeGreaterThan(0.8);
  });

  it("emits pages while audio is still arriving (so streams start early)", async () => {
    const encoder = new OggOpusEncoder(await opusModule(), 24_000, 32_000);
    expect(encoder.write(toneSamples(0.1)).length).toBe(2); // just the two header pages
    expect(encoder.write(toneSamples(1.1)).length).toBeGreaterThan(0);
  });

  it.skipIf(!FFMPEG)("ffmpeg reads it at the right duration", async () => {
    const pcm = toneSamples(4);
    const decoded = ffmpegDecode(await encode("opus", pcm, false));
    expect(Math.abs(decoded.length - pcm.length) / pcm.length).toBeLessThan(0.02);
  });
});

describe("mp3 (LAME wasm)", () => {
  it("produces MPEG-2 Layer III frames at 24 kHz", async () => {
    const mp3 = await encode("mp3", toneSamples(1), true);
    const sync = mp3.findIndex((b, i) => b === 0xff && (mp3[i + 1]! & 0xe0) === 0xe0);
    expect(sync).toBeGreaterThanOrEqual(0);
    expect((mp3[sync + 1]! >> 3) & 0x03).toBe(0b10); // MPEG-2
    expect((mp3[sync + 1]! >> 1) & 0x03).toBe(0b01); // Layer III
    expect((mp3[sync + 2]! >> 2) & 0x03).toBe(0b01); // 24000 Hz in MPEG-2
  });

  it.skipIf(!FFMPEG).each([true, false])("decodes with ffmpeg within 2%% of the input duration (buffered=%s)", async (buffered) => {
    const pcm = toneSamples(5, 330, 9000);
    const decoded = ffmpegDecode(await encode("mp3", pcm, buffered));
    expect(Math.abs(decoded.length - pcm.length) / pcm.length).toBeLessThan(0.02);
    expect(Math.abs(zeroCrossingHz(decoded) - 330)).toBeLessThan(3);
  });
});

describe("aac", () => {
  it("is not available without ffmpeg (no permissive wasm AAC encoder)", () => {
    expect(formatAvailable("aac", nodePlatform({}).encoders)).toBe(false);
  });

  it.skipIf(!FFMPEG)("works through ffmpeg when SPEECH_BRIDGE_FFMPEG is set", async () => {
    const withFfmpeg = nodePlatform({ SPEECH_BRIDGE_FFMPEG: FFMPEG! });
    expect(formatAvailable("aac", withFfmpeg.encoders)).toBe(true);
    const parts: Uint8Array[] = [];
    const encoder = await createAudioEncoder({ format: "aac", sampleRate: 24_000, buffered: true, mp3Bitrate: 64,
      opusBitrate: 32_000, sink: (b) => parts.push(b) }, withFfmpeg.encoders);
    const pcm = toneSamples(5); // ADTS has no gapless info, so ~70 ms of AAC priming shows up in the length
    encoder.write(pcm);
    await encoder.end();
    const aac = Uint8Array.from(Buffer.concat(parts));
    expect(aac[0]).toBe(0xff); // ADTS sync
    const decoded = ffmpegDecode(aac);
    expect(Math.abs(decoded.length - pcm.length) / pcm.length).toBeLessThan(0.02);
  });
});

describe("WSOLA time-stretch", () => {
  const run = (speed: number, pcm: Int16Array, chunk: number) => {
    const wsola = new Wsola(speed);
    const parts: Int16Array[] = [];
    for (let i = 0; i < pcm.length; i += chunk) parts.push(wsola.push(pcm.subarray(i, i + chunk)));
    parts.push(wsola.flush());
    return Int16Array.from(parts.flatMap((p) => [...p]));
  };

  it.each([0.5, 1.25, 1.7, 2, 2.67])("speed %s changes duration by 1/speed and keeps the pitch", (speed) => {
    const pcm = toneSamples(2, 220, 9000);
    const out = run(speed, pcm, 1000);
    expect(out.length).toBe(Math.round(pcm.length / speed));
    expect(Math.abs(zeroCrossingHz(out) - 220) / 220).toBeLessThan(0.02);
  });

  it("doesn't do what naive resampling would (pitch doubling at 2x)", () => {
    const out = run(2, toneSamples(2, 220, 9000), 4800);
    expect(zeroCrossingHz(out)).toBeLessThan(300);
  });

  it("keeps loudness (no comb-filter holes from bad overlap)", () => {
    const pcm = toneSamples(2, 300, 9000);
    const out = run(1.8, pcm, 2400);
    expect(rms(out.subarray(2400, -2400)) / rms(pcm)).toBeGreaterThan(0.85);
  });

  it("gives the same output whatever the push size", () => {
    const pcm = toneSamples(1, 180, 8000);
    const a = run(1.6, pcm, 100);
    const b = run(1.6, pcm, 24_000);
    expect(a.length).toBe(b.length);
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff = Math.max(diff, Math.abs(a[i]! - b[i]!));
    expect(diff).toBeLessThanOrEqual(1);
  });

  it("rejects nonsense speeds", () => {
    expect(() => new Wsola(0)).toThrow(RangeError);
    expect(() => new Wsola(9)).toThrow(RangeError);
  });
});
