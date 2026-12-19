import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { AudioEncoder, EncoderOptions, EncoderPlatform } from "./audio/encoders.ts";
import { CONTENT_TYPES } from "./audio/encoders.ts";
import { pcmToBytes } from "./audio/wav.ts";
import type { Platform } from "./app.ts";
import { connectNode } from "./realtime/node-socket.ts";
import type { ResponseFormat } from "./schema.ts";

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
    fetch: globalThis.fetch,
    log: (entry) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`),
  };
}
