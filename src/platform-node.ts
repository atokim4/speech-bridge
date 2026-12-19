import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { AudioEncoder, EncoderOptions, EncoderPlatform } from "./audio/encoders.ts";
import { CONTENT_TYPES } from "./audio/encoders.ts";
import { pcmToBytes } from "./audio/wav.ts";
import type { Platform } from "./app.ts";
import { connectNode } from "./realtime/node-socket.ts";
import type { ResponseFormat } from "./schema.ts";
import { invalid } from "./errors.ts";
import { ANALYSIS_RATE, type Pcm } from "./transcribe/pcm.ts";
import { defaultModelDir, nodeAligner } from "./align-node.ts";

const require = createRequire(import.meta.url);

function cachedModule(specifier: string): () => Promise<WebAssembly.Module> {
  let promise: Promise<WebAssembly.Module> | null = null;
  return () => (promise ??= readFile(require.resolve(specifier)).then((bytes) => WebAssembly.compile(bytes)));
}

/** AAC (ADTS) through an ffmpeg binary, for the Docker image built WITH_FFMPEG=1. */
export function ffmpegEncoder(ffmpeg: string): (options: EncoderOptions) => AudioEncoder {
  return (options) => {
    const child = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "s16le", "-ar", String(options.sampleRate),
      "-ac", "1", "-i", "pipe:0", "-c:a", "aac", "-b:a", "64k", "-f", "adts", "pipe:1"], { stdio: ["pipe", "pipe", "pipe"] });
    let aborted = false;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (!aborted) options.sink(new Uint8Array(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.stdin.on("error", () => {}); // reported through the exit code
    const exited = new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => (code === 0 || aborted ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${stderr.trim()}`))));
    });
    exited.catch(() => {});
    return {
      contentType: CONTENT_TYPES.aac,
      write: (pcm) => {
        if (!aborted) child.stdin.write(pcmToBytes(pcm));
      },
      end: async () => {
        child.stdin.end();
        await exited;
      },
      abort: () => {
        aborted = true;
        child.kill("SIGKILL");
      },
    };
  };
}

/**
 * Any container ffmpeg reads -> mono float PCM at 16 kHz. Goes through a temp file, not a pipe, because mp4/m4a
 * with the moov atom at the end can't be read from a stream. A file ffmpeg can't read is a 400, like OpenAI's.
 */
export function ffmpegDecoder(ffmpeg: string, timeoutMs = 120_000): (bytes: Uint8Array, filename: string) => Promise<Pcm> {
  return async (bytes, filename) => {
    const dir = await mkdtemp(join(tmpdir(), "speech-bridge-"));
    const extension = /\.([a-z0-9]{1,5})$/i.exec(filename)?.[1] ?? "bin";
    const input = join(dir, `input.${extension}`);
    try {
      await writeFile(input, bytes);
      const pcm = await new Promise<Buffer>((resolve, reject) => {
        const child = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", "-i", input, "-vn", "-ac", "1",
          "-ar", String(ANALYSIS_RATE), "-f", "f32le", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
        const out: Buffer[] = [];
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString()).slice(-1000);
        });
        child.on("error", reject);
        child.on("close", (code) => code === 0 ? resolve(Buffer.concat(out))
          : reject(invalid(`Audio file might be corrupted or unsupported (ffmpeg: ${stderr.replaceAll(input, filename).trim().split("\n").pop() ?? code}).`,
            "file", "invalid_value")));
      });
      const samples = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.byteLength & ~3)));
      return { samples, sampleRate: ANALYSIS_RATE };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

export function nodePlatform(env: Record<string, string | undefined> = process.env): Platform {
  // Only offer AAC when the binary is really there (the Docker image sets the path whether or not it installed ffmpeg).
  const configured = env.SPEECH_BRIDGE_FFMPEG?.trim();
  const ffmpeg = configured && existsSync(configured) ? configured : undefined;
  const encoders: EncoderPlatform = {
    wasm: { opus: cachedModule("@evan/opus/wasm/opus.wasm"), mp3: cachedModule("wasm-media-encoders/wasm/mp3") },
    ...(ffmpeg ? { external: ffmpegEncoder(ffmpeg), externalFormats: new Set<ResponseFormat>(["aac"]) } : {}),
  };
  return {
    connect: connectNode,
    encoders,
    ...(ffmpeg ? { decodeAudio: ffmpegDecoder(ffmpeg) } : {}),
    // Lazy: nothing is loaded or downloaded until the first request that asks for word timestamps.
    ...(env.SPEECH_BRIDGE_WORD_TIMING?.trim() === "aligned" ? { aligner: nodeAligner({
      ...(env.SPEECH_BRIDGE_ALIGNER_URL?.trim() ? { url: env.SPEECH_BRIDGE_ALIGNER_URL.trim() } : {}),
      ...(env.SPEECH_BRIDGE_ALIGNER_SHA256?.trim() ? { sha256: env.SPEECH_BRIDGE_ALIGNER_SHA256.trim().toLowerCase() } : {}),
      ...(env.SPEECH_BRIDGE_ALIGNER_THREADS?.trim() ? { threads: Math.max(1, Math.min(16, Number(env.SPEECH_BRIDGE_ALIGNER_THREADS) || 2)) } : {}),
      modelDir: defaultModelDir(env),
    }) } : {}),
    fetch: globalThis.fetch,
    log: (entry) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`),
  };
}
