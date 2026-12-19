import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** ffmpeg from $FFMPEG or PATH, or null (tests that need it are skipped, and say so). */
export const FFMPEG: string | null = (() => {
  const candidates = [process.env.FFMPEG, "ffmpeg"].filter(Boolean) as string[];
  for (const bin of candidates) {
    if (bin !== "ffmpeg" && !existsSync(bin)) continue;
    try {
      execFileSync(bin, ["-version"], { stdio: "ignore" });
      return bin;
    } catch {
      // try the next one
    }
  }
  return null;
})();

/** Decodes any file ffmpeg reads to 24 kHz mono s16le. */
export function ffmpegDecode(bytes: Uint8Array, inputArgs: string[] = []): Int16Array {
  if (!FFMPEG) throw new Error("ffmpeg not available");
  const dir = mkdtempSync(join(tmpdir(), "sb-ff-"));
  try {
    const file = join(dir, "in");
    writeFileSync(file, bytes);
    const out = execFileSync(FFMPEG, ["-v", "error", ...inputArgs, "-i", file, "-f", "s16le", "-ar", "24000", "-ac", "1", "-"],
      { maxBuffer: 64 * 1024 * 1024 });
    return new Int16Array(out.buffer, out.byteOffset, out.length / 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Mono Int16 tone as an Int16Array. */
export function toneSamples(seconds: number, hz = 440, amplitude = 8000, rate = 24_000): Int16Array {
  const n = Math.round(rate * seconds);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / rate));
  return pcm;
}

/** Frequency estimate from upward zero crossings (good enough for a clean tone). */
export function zeroCrossingHz(pcm: Int16Array, rate = 24_000): number {
  const margin = Math.min(2400, Math.floor(pcm.length / 10));
  let crossings = 0;
  for (let i = margin + 1; i < pcm.length - margin; i++) if (pcm[i - 1]! < 0 && pcm[i]! >= 0) crossings++;
  return crossings / ((pcm.length - 2 * margin) / rate);
}

export function rms(pcm: Int16Array): number {
  let sum = 0;
  for (const v of pcm) sum += v * v;
  return Math.sqrt(sum / Math.max(1, pcm.length));
}

/** Splits an Ogg stream into packets (enough of RFC 3533 for the tests). */
export function oggPackets(bytes: Uint8Array): { packets: Uint8Array[]; pages: Array<{ granule: bigint; flags: number; seq: number }> } {
  const packets: Uint8Array[] = [];
  const pages: Array<{ granule: bigint; flags: number; seq: number }> = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let partial: number[] = [];
  while (offset < bytes.length) {
    if (String.fromCharCode(...bytes.subarray(offset, offset + 4)) !== "OggS") throw new Error(`no OggS at ${offset}`);
    const flags = bytes[offset + 5]!;
    const granule = view.getBigInt64(offset + 6, true);
    const seq = view.getUint32(offset + 18, true);
    const count = bytes[offset + 26]!;
    const laces = bytes.subarray(offset + 27, offset + 27 + count);
    let body = offset + 27 + count;
    for (const lace of laces) {
      partial.push(...bytes.subarray(body, body + lace));
      body += lace;
      if (lace < 255) {
        packets.push(Uint8Array.from(partial));
        partial = [];
      }
    }
    pages.push({ granule, flags, seq });
    offset = body;
  }
  return { packets, pages };
}
