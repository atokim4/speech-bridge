import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { nodePlatform } from "../src/platform-node.ts";
import { clockStamp, compressionRatio, toSrt, toVtt } from "../src/transcribe/format.ts";
import { decodeWav, encodeWav16, resample } from "../src/transcribe/pcm.ts";
import { parseTranscriptionForm } from "../src/transcribe/request.ts";
import { mapLimit } from "../src/transcribe/upstream.ts";
import { detectSpeech, planSegments } from "../src/transcribe/vad.ts";
import { estimateWordTimes, splitWords } from "../src/transcribe/words.ts";
import { FFMPEG } from "./helpers/media.ts";
import { multipart, pitchTranscriber, startFakeOpenAI, synth, wavOf, type SttHandler, type Utterance } from "./helpers/stt.ts";

const SPEECH: Utterance[] = [
  { start: 0.62, end: 2.4, f0: 110, text: "The quick brown fox jumps." },
  { start: 3.35, end: 6.1, f0: 170, text: "Over the lazy dog, twice." },
  { start: 7.0, end: 9.55, f0: 240, text: "Then it naps in the sun." },
];
const TOTAL = 10.5;

const servers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

async function bridge(handler: SttHandler, env: Record<string, string> = {}, platform: Record<string, unknown> = {}) {
  const stub = await startFakeOpenAI(handler);
  servers.push(stub);
  const logs: Array<Record<string, unknown>> = [];
  const fullEnv = { SPEECH_BRIDGE_UPSTREAM: stub.url, SPEECH_BRIDGE_STT_MAX_BACKOFF_MS: "5", ...env };
  const app = createApp(loadConfig(fullEnv), { ...nodePlatform(fullEnv), log: (e) => logs.push(e), ...platform });
  const call = (form: FormData, path = "/v1/audio/transcriptions", headers: Record<string, string> = {}) =>
    app.fetch(new Request(`http://bridge.test${path}`, {
      method: "POST", body: form, headers: { authorization: "Bearer sk-test-123", ...headers },
    }));
  return { stub, call, logs };
}

const speechWav = () => wavOf(synth(SPEECH, TOTAL));
const whisperForm = (fields: Record<string, string | string[]>, bytes = speechWav(), name = "talk.wav") =>
  multipart({ model: "whisper-1", ...fields }, { bytes, name });

describe("pcm", () => {
  it("round-trips 16-bit WAV and reads 24-bit stereo and float", () => {
    const pcm = synth(SPEECH.slice(0, 1), 3);
    const back = decodeWav(encodeWav16(pcm));
    expect(back.sampleRate).toBe(16_000);
    expect(back.samples.length).toBe(pcm.samples.length);
    expect(Math.abs(back.samples[12_000]! - pcm.samples[12_000]!)).toBeLessThan(1e-4);

    const frames = 4;
    const buf = new Uint8Array(44 + frames * 6);
    const v = new DataView(buf.buffer);
    buf.set([..."RIFF"].map((c) => c.charCodeAt(0)), 0);
    v.setUint32(4, 36 + frames * 6, true);
    buf.set([..."WAVEfmt "].map((c) => c.charCodeAt(0)), 8);
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, 48_000, true);
    v.setUint32(28, 48_000 * 6, true); v.setUint16(32, 6, true); v.setUint16(34, 24, true);
    buf.set([..."data"].map((c) => c.charCodeAt(0)), 36);
    v.setUint32(40, frames * 6, true);
    // frame 0: L = +0.5, R = -0.5 -> mono 0; frame 1: both +0.5
    const put24 = (o: number, x: number) => { const n = Math.round(x * 8388607); buf[o] = n & 255; buf[o + 1] = (n >> 8) & 255; buf[o + 2] = (n >> 16) & 255; };
    put24(44, 0.5); put24(47, -0.5); put24(50, 0.5); put24(53, 0.5);
    const stereo = decodeWav(buf);
    expect(stereo.sampleRate).toBe(48_000);
    expect(Math.abs(stereo.samples[0]!)).toBeLessThan(1e-6);
    expect(stereo.samples[1]).toBeCloseTo(0.5, 4);
    expect(resample(stereo, 16_000).sampleRate).toBe(16_000);
  });

  it("rejects non-WAV bytes with an UnsupportedAudioError", () => {
    expect(() => decodeWav(new TextEncoder().encode("ID3\u0003 not a wav at all"))).toThrow(/RIFF/);
  });
});

describe("vad", () => {
  it("finds each utterance within 40 ms of its true edges", () => {
    const vad = detectSpeech(synth(SPEECH, TOTAL));
    expect(vad.regions).toHaveLength(3);
    vad.regions.forEach((r, i) => {
      expect(Math.abs(r.start - SPEECH[i]!.start)).toBeLessThan(0.04);
      expect(Math.abs(r.end - SPEECH[i]!.end)).toBeLessThan(0.04);
    });
  });

  it("returns nothing for silence and steady noise", () => {
    expect(detectSpeech(synth([], 5)).regions).toEqual([]);
    expect(detectSpeech({ samples: new Float32Array(16_000), sampleRate: 16_000 }).regions).toEqual([]);
  });

  it("keeps short pauses inside a segment and caps segments at maxSegmentSec", () => {
    const close: Utterance[] = [
      { start: 0.5, end: 2, f0: 120, text: "a" }, { start: 2.3, end: 4, f0: 120, text: "b" },
      { start: 5, end: 6, f0: 120, text: "c" },
    ];
    const plan = planSegments(detectSpeech(synth(close, 7)));
    expect(plan).toHaveLength(2);
    expect(plan[0]!.regions).toHaveLength(2);

    const long = synth([{ start: 0.2, end: 70, f0: 150, text: "x" }], 71);
    const capped = planSegments(detectSpeech(long), { maxSegmentSec: 30 });
    expect(capped.length).toBe(3);
    for (const s of capped) expect(s.end - s.start).toBeLessThanOrEqual(30.001);
    expect(capped[0]!.end).toBeCloseTo(capped[1]!.start, 6);
  });
});

describe("request", () => {
  const file = { bytes: new Uint8Array([1, 2, 3]), name: "a.wav" };
  const parse = (fields: Record<string, string | string[]>, f: typeof file | null = file) =>
    () => parseTranscriptionForm(multipart({ model: "whisper-1", ...fields }, f ?? undefined), "transcribe");

  it("validates like whisper-1", () => {
    expect(parse({}, null)).toThrow(/Missing required parameter: 'file'/);
    expect(parse({ response_format: "xml" })).toThrow(/response_format/);
    expect(parse({ "timestamp_granularities[]": "word" })).toThrow(/verbose_json/);
    expect(parse({ response_format: "verbose_json", "timestamp_granularities[]": "char" })).toThrow(/'char'/);
    expect(parse({ language: "en", "languages[]": "fr" })).toThrow(/not both/);
    expect(parse({ temperature: "1.5" })).toThrow(/temperature/);
    expect(parse({ "keywords[]": "a<b" })).toThrow(/Keywords/);
    expect(parse({}, { bytes: new Uint8Array([1]), name: "notes.txt" })).toThrow(/Invalid file format/);
  });

  it("maps language to languages[] and defaults granularity to segment", () => {
    const r = parse({ language: "French", response_format: "verbose_json", prompt: "Names: Zoë" })();
    expect(r.languages).toEqual(["fr"]);
    expect([...r.granularities]).toEqual(["segment"]);
    expect(r.prompt).toBe("Names: Zoë");
    const both = parse({ response_format: "verbose_json", "timestamp_granularities[]": ["word", "segment"], "languages[]": ["uz", "ru"] })();
    expect([...both.granularities].sort()).toEqual(["segment", "word"]);
    expect(both.languages).toEqual(["uz", "ru"]);
  });
});

describe("formats", () => {
  it("writes whisper-style srt and vtt", () => {
    expect(clockStamp(3725.5, ",")).toBe("01:02:05,500");
    const cues = [{ start: 0.62, end: 2.4, text: " Hello there." }, { start: 3.35, end: 6.1, text: "Bye." }];
    expect(toSrt(cues)).toBe("1\n00:00:00,620 --> 00:00:02,400\nHello there.\n\n2\n00:00:03,350 --> 00:00:06,100\nBye.\n\n");
    expect(toVtt(cues)).toBe("WEBVTT\n\n00:00:00.620 --> 00:00:02.400\nHello there.\n\n00:00:03.350 --> 00:00:06.100\nBye.\n\n");
  });

  it("computes compression_ratio the way whisper does (zlib level 6)", async () => {
    // python3 -c "import zlib;t=b'the the the the the the the the';print(len(t)/len(zlib.compress(t)))"
    expect(await compressionRatio("the the the the the the the the")).toBe(2.2142857142857144);
    expect(await compressionRatio("")).toBe(0);
  });

  it("estimates word times inside voiced regions only", () => {
    expect(splitWords("Hello, world! It's a well-known “fact”.")).toEqual(["Hello", "world", "It's", "a", "well-known", "fact"]);
    const words = estimateWordTimes("one two three four", [{ start: 1, end: 2 }, { start: 3, end: 4 }]);
    expect(words).toHaveLength(4);
    for (let i = 1; i < words.length; i++) expect(words[i]!.start).toBeGreaterThanOrEqual(words[i - 1]!.end);
    for (const w of words) expect(w.start < 2 || w.start >= 3).toBe(true);
    expect(words[0]!.start).toBe(1);
    expect(words[3]!.end).toBeLessThanOrEqual(4);
  });
});

describe("mapLimit", () => {
  it("never runs more than the limit and stops after the first failure", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, new AbortController().signal, async (x) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return x * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(peak).toBe(3);
    let started = 0;
    await expect(mapLimit([1, 2, 3, 4, 5, 6], 2, new AbortController().signal, async (x) => {
      started++;
      if (x === 2) throw new Error("boom");
      await new Promise((r) => setTimeout(r, 5));
      return x;
    })).rejects.toThrow("boom");
    expect(started).toBeLessThan(6);
  });
});

describe("POST /v1/audio/transcriptions (bridge)", () => {
  it("clipy#1006: verbose_json + timestamp_granularities to gpt-transcribe is a 400; through the bridge it is a 200 whisper shape", async () => {
    const { stub, call } = await bridge(pitchTranscriber(SPEECH));
    const fields = { model: "gpt-transcribe", response_format: "verbose_json", "timestamp_granularities[]": "segment", language: "en" };
    const direct = await fetch(`${stub.url}/v1/audio/transcriptions`, { method: "POST",
      body: multipart(fields, { bytes: speechWav(), name: "talk.wav" }) });
    expect(direct.status).toBe(400);

    const res = await call(multipart(fields, { bytes: speechWav(), name: "talk.wav" }));
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.task).toBe("transcribe");
    expect(body.language).toBe("english");
    expect(body.segments).toHaveLength(3);
    expect(body.text).toBe(SPEECH.map((s) => s.text).join(" "));
  });

  it("returns verbose_json segments + words with true-edge error under 40 ms, and sends gpt-transcribe's own fields", async () => {
    const { stub, call, logs } = await bridge(pitchTranscriber(SPEECH));
    const res = await call(whisperForm({ response_format: "verbose_json", "timestamp_granularities[]": ["segment", "word"],
      language: "en", prompt: "A fox story.", temperature: "0.2" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-speech-bridge-word-timing")).toBe("estimated");
    expect(res.headers.get("x-speech-bridge-segments")).toBe("3");
    const body = await res.json() as Record<string, any>;
    expect(body.duration).toBeCloseTo(TOTAL, 2);
    expect(body.usage).toEqual({ type: "duration", seconds: 11 });
    body.segments.forEach((s: Record<string, any>, i: number) => {
      expect(s.id).toBe(i);
      expect(Math.abs(s.start - SPEECH[i]!.start)).toBeLessThan(0.04);
      expect(Math.abs(s.end - SPEECH[i]!.end)).toBeLessThan(0.04);
      expect(s.text).toBe(` ${SPEECH[i]!.text}`);
      expect(s.tokens).toEqual([]);
      expect(s.avg_logprob).toBe(-0.25);
      expect(s.compression_ratio).toBeGreaterThan(0);
      expect(s.no_speech_prob).toBeGreaterThanOrEqual(0);
      expect(s.no_speech_prob).toBeLessThan(0.2);
      expect(s.seek).toBe(Math.round(s.start * 100));
    });
    expect(body.words.map((w: { word: string }) => w.word)).toEqual(SPEECH.flatMap((s) => splitWords(s.text)));
    for (const w of body.words) {
      const inside = SPEECH.some((s) => w.start >= s.start - 0.05 && w.end <= s.end + 0.05);
      expect(inside, JSON.stringify(w)).toBe(true);
    }

    expect(stub.seen).toHaveLength(3);
    for (const seen of stub.seen) {
      expect(seen.fields.model).toEqual(["gpt-transcribe"]);
      expect(seen.fields.response_format).toEqual(["json"]);
      expect(seen.fields["languages[]"]).toEqual(["en"]);
      expect(seen.fields.language).toBeUndefined();
      expect(seen.fields.temperature).toBeUndefined();
      expect(seen.fields.prompt).toEqual(["A fox story."]);
      expect(seen.fields["include[]"]).toEqual(["logprobs"]);
      expect(seen.headers.authorization).toBe("Bearer sk-test-123");
    }
    expect(logs.at(-1)).toMatchObject({ path: "/v1/audio/transcriptions", route: "bridge", status: 200, segments: 3 });
    expect(JSON.stringify(logs)).not.toContain("quick brown");
  });

  it("returns words without segments when only word granularity is asked for", async () => {
    const { call } = await bridge(pitchTranscriber(SPEECH));
    const body = await (await call(whisperForm({ response_format: "verbose_json", "timestamp_granularities[]": "word" }))).json() as Record<string, unknown>;
    expect(body.segments).toBeUndefined();
    expect(Array.isArray(body.words)).toBe(true);
  });

  it("writes srt and vtt from the VAD segments", async () => {
    const { call } = await bridge(pitchTranscriber(SPEECH));
    const srt = await call(whisperForm({ response_format: "srt" }));
    expect(srt.headers.get("content-type")).toContain("text/plain");
    const text = await srt.text();
    expect(text.split("\n\n").filter(Boolean)).toHaveLength(3);
    expect(text).toMatch(/^1\n00:00:00,6\d\d --> 00:00:02,[34]\d\d\nThe quick brown fox jumps\.\n\n2\n/);
    const vtt = await (await call(whisperForm({ response_format: "vtt" }))).text();
    expect(vtt.startsWith("WEBVTT\n\n00:00:00.6")).toBe(true);
  });

  it("json and text for whisper-1 send the original file once, no decoding", async () => {
    const { stub, call } = await bridge(() => ({ body: { text: " Hello world. ", languages: [{ code: "en" }],
      usage: { type: "tokens", input_tokens: 3, output_tokens: 2, total_tokens: 5 } } }));
    const mp3ish = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 9]);
    const json = await call(whisperForm({}, mp3ish, "memo.mp3"));
    expect(json.status).toBe(200);
    expect(await json.json()).toEqual({ text: " Hello world. ", usage: { type: "tokens", input_tokens: 3, output_tokens: 2, total_tokens: 5 } });
    expect(stub.seen[0]!.file!.name).toBe("memo.mp3");
    expect(stub.seen[0]!.fields.model).toEqual(["gpt-transcribe"]);
    expect(await (await call(whisperForm({ response_format: "text" }, mp3ish, "memo.mp3"))).text()).toBe("Hello world.\n");
  });

  it("passes gpt-transcribe + json and unknown models (diarize) straight through, unvalidated", async () => {
    const { stub, call, logs } = await bridge(() => ({ body: { text: "native" } }));
    const res = await call(multipart({ model: "gpt-transcribe", "languages[]": "en" }, { bytes: speechWav(), name: "a.wav" }));
    expect(await res.json()).toEqual({ text: "native" });
    expect(stub.seen[0]!.fields["languages[]"]).toEqual(["en"]);
    await call(multipart({ model: "gpt-4o-transcribe-diarize", response_format: "diarized_json", chunking_strategy: "auto" },
      { bytes: speechWav(), name: "a.wav" }));
    expect(stub.seen[1]!.fields.response_format).toEqual(["diarized_json"]);
    await call(multipart({ model: "toString", response_format: "verbose_json" }, { bytes: speechWav(), name: "a.wav" }));
    expect(stub.seen[2]!.fields.model).toEqual(["toString"]);
    expect(logs.map((l) => l.route)).toEqual(["passthrough", "passthrough", "passthrough"]);
  });

  it("retries 429 with retry-after and then succeeds", async () => {
    let calls = 0;
    const ok = pitchTranscriber(SPEECH);
    const { call } = await bridge((req) => (++calls <= 2
      ? { status: 429, headers: { "retry-after-ms": "1" }, body: { error: { message: "Rate limit", type: "requests", param: null, code: "rate_limit_exceeded" } } }
      : ok(req)));
    const res = await call(whisperForm({ response_format: "srt" }));
    expect(res.status).toBe(200);
    expect(Number(res.headers.get("x-speech-bridge-attempts"))).toBe(5);
  });

  it("passes a 401, a 404 model_not_found and an exhausted 429 through with their bodies and headers", async () => {
    const cases: Array<[number, string, Record<string, string>]> = [[401, "invalid_api_key", {}], [404, "model_not_found", {}],
      [429, "rate_limit_exceeded", { "retry-after": "7", "x-ratelimit-remaining-requests": "0" }]];
    for (const [status, code, headers] of cases) {
      const { call } = await bridge(() => ({ status, headers, body: { error: { message: `nope ${status}`, type: "x", param: null, code } } }),
        { SPEECH_BRIDGE_STT_RETRIES: "1" });
      const res = await call(whisperForm({ response_format: "verbose_json" }));
      expect(res.status).toBe(status);
      expect((await res.json() as { error: { code: string } }).error.code).toBe(code);
      if (status === 429) {
        expect(res.headers.get("retry-after")).toBe("7");
        expect(res.headers.get("x-ratelimit-remaining-requests")).toBe("0");
      }
    }
  });

  it("keeps uploads to the concurrency limit", async () => {
    let running = 0;
    let peak = 0;
    const many: Utterance[] = Array.from({ length: 8 }, (_, i) => ({ start: 0.5 + i * 2, end: 1.7 + i * 2, f0: 100 + i * 30, text: `part ${i}` }));
    const inner = pitchTranscriber(many);
    const { call } = await bridge(async (req) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 15));
      running--;
      return inner(req);
    }, { SPEECH_BRIDGE_STT_CONCURRENCY: "3" });
    const res = await call(whisperForm({ response_format: "verbose_json" }, wavOf(synth(many, 17))));
    const body = await res.json() as { segments: Array<{ text: string }> };
    expect(body.segments.map((s) => s.text.trim())).toEqual(many.map((m) => m.text));
    expect(peak).toBe(3);
  });

  it("answers silence with an empty transcript, not a hallucination", async () => {
    const { stub, call } = await bridge(pitchTranscriber(SPEECH));
    const body = await (await call(whisperForm({ response_format: "verbose_json" }, wavOf(synth([], 4))))).json() as Record<string, unknown>;
    expect(body).toMatchObject({ text: "", segments: [] });
    expect(stub.seen).toHaveLength(0);
  });

  it("without a decoder, a non-WAV file for a timed format is a clear 400", async () => {
    const { call } = await bridge(pitchTranscriber(SPEECH), {}, { decodeAudio: undefined });
    const res = await call(whisperForm({ response_format: "srt" }, new Uint8Array([0xff, 0xfb, 0x90, 0, 1, 2, 3, 4, 5, 6, 7, 8]), "a.mp3"));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unsupported_audio");
  });

  it.skipIf(!FFMPEG)("decodes mp3 through ffmpeg on Node and keeps the timings", async () => {
    const { execFileSync } = await import("node:child_process");
    const mp3 = new Uint8Array(execFileSync(FFMPEG!, ["-hide_banner", "-loglevel", "error", "-f", "wav", "-i", "pipe:0",
      "-c:a", "libmp3lame", "-b:a", "64k", "-f", "mp3", "pipe:1"], { input: speechWav() }));
    const { call } = await bridge(pitchTranscriber(SPEECH), { SPEECH_BRIDGE_FFMPEG: FFMPEG! });
    const res = await call(whisperForm({ response_format: "verbose_json" }, mp3, "talk.mp3"));
    expect(res.status).toBe(200);
    const body = await res.json() as { segments: Array<{ start: number; end: number }> };
    expect(body.segments).toHaveLength(3);
    // mp3 encoder delay shifts everything by ~25-50 ms; the edges still land within 80 ms.
    body.segments.forEach((s, i) => expect(Math.abs(s.start - SPEECH[i]!.start)).toBeLessThan(0.08));
    const bad = await call(whisperForm({ response_format: "srt" }, new Uint8Array(64).fill(7), "broken.mp3"));
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).not.toContain("/tmp");
  });

  it("upstream-first: uses whisper-1 while it lives, and the bridge once it's gone", async () => {
    let gone = false;
    const inner = pitchTranscriber(SPEECH);
    const { stub, call } = await bridge((req) => {
      if (req.fields.model?.[0] === "whisper-1") {
        return gone ? { status: 404, body: { error: { message: "The model `whisper-1` does not exist", type: "invalid_request_error", param: null, code: "model_not_found" } } }
          : { body: "1\n00:00:00,000 --> 00:00:01,000\nreal whisper\n\n" };
      }
      return inner(req);
    }, { SPEECH_BRIDGE_ROUTE: "upstream-first" });
    const live = await call(whisperForm({ response_format: "srt" }));
    expect(await live.text()).toContain("real whisper");
    gone = true;
    const after = await (await call(whisperForm({ response_format: "srt" }))).text();
    expect(after).toContain("The quick brown fox");
    expect(stub.seen.filter((s) => s.fields.model?.[0] === "gpt-transcribe")).toHaveLength(3);
  });
});

describe("POST /v1/audio/translations", () => {
  it("transcribes, translates each segment with the chat model and keeps the timings", async () => {
    const french: Utterance[] = SPEECH.map((s, i) => ({ ...s, text: ["Le renard saute.", "Sur le chien, deux fois.", "Puis il dort."][i]! }));
    const inner = pitchTranscriber(french);
    const { stub, call } = await bridge((req) => {
      if (req.url === "/v1/chat/completions") {
        const user = (req.json as { messages: Array<{ content: string }> }).messages[1]!.content;
        const { segments } = JSON.parse(user) as { segments: string[] };
        const en: Record<string, string> = { "Le renard saute.": "The fox jumps.", "Sur le chien, deux fois.": "Over the dog, twice.", "Puis il dort.": "Then it sleeps." };
        return { body: { choices: [{ message: { content: JSON.stringify({ translations: segments.map((s) => en[s]) }) } }] } };
      }
      return { ...inner(req) as object, body: { text: (inner(req) as { body: { text: string } }).body.text, languages: [{ code: "fr" }] } };
    });
    const res = await call(whisperForm({ response_format: "verbose_json" }), "/v1/audio/translations");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-speech-bridge-translate-model")).toBe("gpt-6-luna");
    const body = await res.json() as Record<string, any>;
    expect(body.task).toBe("translate");
    expect(body.language).toBe("french");
    expect(body.text).toBe("The fox jumps. Over the dog, twice. Then it sleeps.");
    expect(body.segments[1].start).toBeCloseTo(SPEECH[1]!.start, 1);
    const chat = stub.seen.find((s) => s.url === "/v1/chat/completions")!.json as Record<string, any>;
    expect(chat.model).toBe("gpt-6-luna");
    expect(chat.response_format.json_schema.schema.properties.translations.minItems).toBe(3);

    const srt = await (await call(whisperForm({ response_format: "srt" }), "/v1/audio/translations")).text();
    expect(srt).toContain("Over the dog, twice.");
    const text = await (await call(whisperForm({ response_format: "text" }, speechWav()), "/v1/audio/translations")).text();
    expect(text.endsWith("\n")).toBe(true);
  });

  it("fails loudly (502) when the chat model returns the wrong number of translations", async () => {
    const inner = pitchTranscriber(SPEECH);
    const { call } = await bridge((req) => req.url === "/v1/chat/completions"
      ? { body: { choices: [{ message: { content: JSON.stringify({ translations: ["only one"] }) } }] } }
      : inner(req));
    const res = await call(whisperForm({ response_format: "verbose_json" }), "/v1/audio/translations");
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("translation_mismatch");
  });
});
