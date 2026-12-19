import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { echo, startFakeRealtime, type FakeRealtime } from "./helpers/fake-realtime.ts";
import { FFMPEG, ffmpegDecode } from "./helpers/media.ts";
import { multipart, pitchTranscriber, startFakeOpenAI, synth, wavOf, type Utterance } from "./helpers/stt.ts";

const STT: Utterance[] = [
  { start: 0.4, end: 1.9, f0: 130, text: "Workers can cut audio." },
  { start: 2.8, end: 4.4, f0: 210, text: "Without ffmpeg." },
];

/**
 * Runs src/worker.ts in workerd (`wrangler dev`, local mode) against the fake Realtime server: the Workers build
 * with its outbound WebSocket and wasm imports, not a Node imitation of it. Set WORKER_E2E=0 to skip.
 */
const enabled = process.env.WORKER_E2E !== "0" && existsSync("node_modules/.bin/wrangler");

const freePort = () => new Promise<number>((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});

describe.skipIf(!enabled)("Cloudflare Worker build in workerd", () => {
  let fake: FakeRealtime;
  let stt: Awaited<ReturnType<typeof startFakeOpenAI>>;
  let child: ChildProcess;
  let base = "";

  beforeAll(async () => {
    fake = await startFakeRealtime(echo(1));
    stt = await startFakeOpenAI(pitchTranscriber(STT));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn("node_modules/.bin/wrangler", ["dev", "--port", String(port), "--ip", "127.0.0.1",
      "--var", `SPEECH_BRIDGE_REALTIME_URL:${fake.url}`, "--var", `SPEECH_BRIDGE_UPSTREAM:${stt.url}`, "--show-interactive-dev-session=false"],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
      detached: true });
    let log = "";
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`wrangler dev did not start:\n${log}`)), 60_000);
      const onData = (chunk: Buffer) => {
        log += chunk.toString();
        if (log.includes("Ready on")) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout!.on("data", onData);
      child.stderr!.on("data", onData);
      child.on("exit", (code) => reject(new Error(`wrangler exited ${code}:\n${log}`)));
    });
  }, 70_000);

  afterAll(async () => {
    if (child?.pid) {
      try {
        process.kill(-child.pid, "SIGTERM"); // the whole group: wrangler and its workerd
      } catch {
        // already gone
      }
    }
    await fake?.close();
    await stt?.close();
  });

  it("transcribes WAV to whisper verbose_json in pure TS, and says why it can't decode mp3", async () => {
    const post = (form: FormData) => fetch(`${base}/v1/audio/transcriptions`, { method: "POST",
      headers: { authorization: "Bearer sk-test" }, body: form });
    const res = await post(multipart({ model: "whisper-1", response_format: "verbose_json", "timestamp_granularities[]": ["segment", "word"] },
      { bytes: wavOf(synth(STT, 5)), name: "a.wav" }));
    expect(res.status).toBe(200);
    const body = await res.json() as { segments: Array<{ start: number; text: string }>; words: unknown[] };
    expect(body.segments.map((s) => s.text.trim())).toEqual(STT.map((s) => s.text));
    expect(body.segments[1]!.start).toBeCloseTo(2.8, 1);
    expect(body.words).toHaveLength(6);
    const mp3 = await post(multipart({ model: "whisper-1", response_format: "srt" }, { bytes: new Uint8Array([0xff, 0xfb, 0x90, 0, 1, 2, 3]), name: "a.mp3" }));
    expect(mp3.status).toBe(400);
    expect(((await mp3.json()) as { error: { code: string } }).error.code).toBe("unsupported_audio");
  });

  const speech = (body: Record<string, unknown>) => fetch(`${base}/v1/audio/speech`, { method: "POST",
    headers: { authorization: "Bearer sk-test", "content-type": "application/json" },
    body: JSON.stringify({ model: "tts-1", input: "Hello from a Worker.", voice: "alloy", ...body }) });

  it.each(["mp3", "opus", "flac", "wav"])("serves %s through the outbound WebSocket", async (format) => {
    const res = await speech({ response_format: format });
    expect(res.status).toBe(200);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (FFMPEG) {
      const decoded = ffmpegDecode(bytes);
      // 1 s clip: mp3 carries LAME's ~50 ms encoder delay + padding (no gapless tag yet), the rest are sample-exact.
      expect(Math.abs(decoded.length - 24_000) / 24_000).toBeLessThan(format === "mp3" ? 0.07 : 0.01);
    } else expect(bytes.length).toBeGreaterThan(500);
  });

  it("maps voices and validates like the Node build", async () => {
    const res = await speech({ voice: "onyx" });
    expect(res.headers.get("x-speech-bridge-voice")).toBe("cedar");
    await res.arrayBuffer();
    const bad = await speech({ speed: 9 });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { param: "speed" } });
  });

  it("streams SSE", async () => {
    const res = await speech({ model: "gpt-4o-mini-tts", stream_format: "sse", response_format: "pcm" });
    const text = await res.text();
    expect(text).toContain("\"type\":\"speech.audio.delta\"");
    expect(text.trim().split("\n\n").at(-1)).toContain("\"type\":\"speech.audio.done\"");
  });
});
