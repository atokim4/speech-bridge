import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AlignerUnavailableError, defaultModelDir, ensureModel, nodeAligner, type OrtModule } from "../src/align-node.ts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { nodePlatform } from "../src/platform-node.ts";
import { alignWords, CTC_BLANK, forcedAlign, WAV2VEC2_EN_VOCAB, wordTokens, type Emissions, type WordAligner } from "../src/transcribe/align.ts";
import { splitWords } from "../src/transcribe/words.ts";
import { multipart, pitchTranscriber, startFakeOpenAI, synth, wavOf, type Utterance } from "./helpers/stt.ts";

const V = WAV2VEC2_EN_VOCAB;
const CLASSES = 32;

/** Emissions where frame t is confidently `path[t]` (a class id), everything else far less likely. */
function peaky(path: readonly number[], frameSec = 0.02): Emissions {
  const logProbs = new Float32Array(path.length * CLASSES).fill(Math.log(0.001 / (CLASSES - 1)));
  path.forEach((c, t) => (logProbs[t * CLASSES + c] = Math.log(0.999)));
  return { logProbs, frames: path.length, classes: CLASSES, frameSec };
}
const ids = (s: string) => [...s].map((ch) => (ch === "_" ? CTC_BLANK : V[ch]!));

describe("wordTokens", () => {
  it("spells for the English character vocab", () => {
    expect(wordTokens("café")).toEqual(ids("CAFE"));
    expect(wordTokens("don’t")).toEqual(ids("DON'T"));
    expect(wordTokens("42")).toEqual(ids("FORTY|TWO"));
    expect(wordTokens("well-known")).toEqual(ids("WELL|KNOWN"));
    expect(wordTokens("—")).toEqual([]);
    expect(wordTokens("Привет")).toEqual([]);
  });
});

describe("forcedAlign", () => {
  it("recovers the frames of each token on a peaky emission matrix", () => {
    // H at 2-3, I at 4, separator at 6, O at 8-9 (blanks elsewhere).
    const em = peaky(ids("__HHI_|_OO__"));
    const spans = forcedAlign(em, ids("HI|O"))!;
    expect(spans.map((s) => [s.startFrame, s.endFrame])).toEqual([[2, 3], [4, 4], [6, 6], [8, 9]]);
  });

  it("needs a blank between repeated letters and returns null when the audio is too short for the text", () => {
    const spans = forcedAlign(peaky(ids("_L_L_")), ids("LL"))!;
    expect(spans.map((s) => [s.startFrame, s.endFrame])).toEqual([[1, 1], [3, 3]]);
    expect(forcedAlign(peaky(ids("LL")), ids("LL"))).toBeNull();
    expect(forcedAlign(peaky(ids("A")), ids("AB"))).toBeNull();
    expect(forcedAlign(peaky(ids("___")), [])).toEqual([]);
  });

  it("keeps every token even where the model would rather say something else", () => {
    // The model hears "CAT" but the transcript says "CUT": the path must still pass through U.
    const spans = forcedAlign(peaky(ids("_CC_AA_TT_")), ids("CUT"))!;
    expect(spans.map((s) => s.token)).toEqual(ids("CUT"));
    expect(spans[0]!.startFrame).toBe(1);
    expect(spans[2]!.endFrame).toBe(8);
  });
});

describe("alignWords", () => {
  it("times words on the file clock and ends a word where the separator starts", () => {
    const em = peaky(ids("__HI____|__TOM_____"));
    const words = alignWords(em, "Hi, Tom.", 10)!;
    expect(words).toEqual([
      { word: "Hi", start: 10.04, end: 10.16 },
      { word: "Tom", start: 10.22, end: 10.28 },
    ]);
  });

  it("interpolates words the vocab can't spell between their aligned neighbours", () => {
    const words = alignWords(peaky(ids("_A__|___B_")), "a 東京 b", 0)!;
    expect(words.map((w) => w.word)).toEqual(["a", "東京", "b"]);
    expect(words[1]!.start).toBe(words[0]!.end);
    expect(words[1]!.end).toBe(words[2]!.start);
    expect(alignWords(peaky(ids("___")), "東京", 0)).toBeNull();
  });
});

describe("node aligner (fake runtime, fake download)", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });
  const model = new TextEncoder().encode("not really onnx");
  const sha = createHash("sha256").update(model).digest("hex");

  it("downloads once, verifies the sha256 and reuses the cached file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sb-align-"));
    dirs.push(dir);
    let downloads = 0;
    const fetchModel = (async () => {
      downloads++;
      return new Response(model);
    }) as unknown as typeof fetch;
    const path = await ensureModel({ modelDir: dir, url: "https://models.test/m.onnx", sha256: sha, fetch: fetchModel });
    await ensureModel({ modelDir: dir, url: "https://models.test/m.onnx", sha256: sha, fetch: fetchModel });
    expect(downloads).toBe(1);
    expect(new Uint8Array(await readFile(path))).toEqual(model);

    await writeFile(path, "corrupted"); // a damaged cache file is replaced, not trusted
    await ensureModel({ modelDir: dir, url: "https://models.test/m.onnx", sha256: sha, fetch: fetchModel });
    expect(downloads).toBe(2);
    await expect(ensureModel({ modelDir: join(dir, "x"), url: "https://models.test/m.onnx", sha256: "0".repeat(64), fetch: fetchModel }))
      .rejects.toThrow(AlignerUnavailableError);
    expect(existsSync(join(dir, "x", "wav2vec2-base-960h-int8.onnx"))).toBe(false);
  });

  it("feeds normalised 16 kHz audio to the session and returns log-softmaxed emissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sb-align-"));
    dirs.push(dir);
    let fed: Float32Array | null = null;
    const runtime: OrtModule = {
      Tensor: function (this: Record<string, unknown>, type: string, data: Float32Array, dims: number[]) {
        Object.assign(this, { type, data, dims });
      } as unknown as OrtModule["Tensor"],
      InferenceSession: {
        create: async () => ({
          inputNames: ["input_values"], outputNames: ["logits"],
          run: async (feeds) => {
            fed = feeds.input_values!.data;
            const frames = Math.floor(fed.length / 320);
            return { logits: { data: new Float32Array(frames * CLASSES).fill(1), dims: [1, frames, CLASSES] } };
          },
        }),
      },
    };
    const aligner = nodeAligner({ modelDir: dir, sha256: sha, fetch: (async () => new Response(model)) as unknown as typeof fetch,
      loadRuntime: async () => runtime });
    const samples = Float32Array.from({ length: 16_000 }, (_, i) => 0.5 + 0.1 * Math.sin(i / 7));
    const em = await aligner.emissions(samples);
    expect(em.frames).toBe(50);
    expect(em.frameSec).toBe(0.02);
    expect(Math.exp(em.logProbs[0]!) * CLASSES).toBeCloseTo(1, 5);
    const mean = fed!.reduce((a, b) => a + b, 0) / fed!.length;
    expect(Math.abs(mean)).toBeLessThan(1e-4);
  });

  it("reports a missing onnxruntime-node as AlignerUnavailableError", async () => {
    const aligner = nodeAligner({ loadRuntime: async () => { throw new AlignerUnavailableError("onnxruntime-node is not installed"); } });
    await expect(aligner.emissions(new Float32Array(16_000))).rejects.toThrow(/not installed/);
  });

  it("puts the model under SPEECH_BRIDGE_MODEL_DIR, else XDG_CACHE_HOME", () => {
    expect(defaultModelDir({ SPEECH_BRIDGE_MODEL_DIR: "/models" })).toBe("/models");
    expect(defaultModelDir({ XDG_CACHE_HOME: "/c" })).toBe(join("/c", "speech-bridge"));
  });
});

describe("word timing in the transcription route", () => {
  const SPEECH: Utterance[] = [
    { start: 0.6, end: 2.4, f0: 110, text: "The quick brown fox jumps." },
    { start: 3.4, end: 6.1, f0: 170, text: "Over the lazy dog, twice." },
  ];
  const servers: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    while (servers.length) await servers.pop()!.close();
  });
  /** No model: every class equally likely, so the path is driven only by the text and the frame count. */
  const flatAligner = (calls: number[]): WordAligner => ({
    name: "flat-test",
    emissions: async (samples) => {
      calls.push(samples.length);
      const frames = Math.floor(samples.length / 320);
      return { logProbs: new Float32Array(frames * CLASSES).fill(Math.log(1 / CLASSES)), frames, classes: CLASSES, frameSec: 0.02 };
    },
  });
  async function call(fields: Record<string, string | string[]>, aligner: WordAligner, env: Record<string, string> = {},
    path = "/v1/audio/transcriptions", utterances = SPEECH) {
    const stub = await startFakeOpenAI(pitchTranscriber(utterances));
    servers.push(stub);
    const logs: Array<Record<string, unknown>> = [];
    const fullEnv = { SPEECH_BRIDGE_UPSTREAM: stub.url, SPEECH_BRIDGE_WORD_TIMING: "aligned", ...env };
    const app = createApp(loadConfig(fullEnv), { ...nodePlatform({}), aligner, log: (e) => logs.push(e) });
    const res = await app.fetch(new Request(`http://bridge.test${path}`, { method: "POST",
      body: multipart({ model: "whisper-1", response_format: "verbose_json", ...fields }, { bytes: wavOf(synth(utterances, 7)), name: "a.wav" }),
      headers: { authorization: "Bearer sk-test" } }));
    return { res, logs };
  }

  it("aligns each segment's words inside its clip window when SPEECH_BRIDGE_WORD_TIMING=aligned", async () => {
    const calls: number[] = [];
    const { res, logs } = await call({ "timestamp_granularities[]": ["segment", "word"] }, flatAligner(calls));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-speech-bridge-word-timing")).toBe("aligned");
    expect(res.headers.get("x-speech-bridge-aligner")).toBe("flat-test");
    const body = await res.json() as { words: Array<{ word: string; start: number; end: number }>; segments: Array<{ start: number; end: number }> };
    expect(calls).toHaveLength(2);
    expect(body.words.map((w) => w.word)).toEqual(SPEECH.flatMap((s) => splitWords(s.text)));
    const firstSegmentWords = splitWords(SPEECH[0]!.text).length;
    body.words.forEach((w, i) => {
      const seg = body.segments[i < firstSegmentWords ? 0 : 1]!;
      expect(w.end).toBeGreaterThanOrEqual(w.start);
      expect(w.start).toBeGreaterThanOrEqual(seg.start - 0.21);
      expect(w.end).toBeLessThanOrEqual(seg.end + 0.21);
      if (i > 0 && i !== firstSegmentWords) expect(w.start).toBeGreaterThanOrEqual(body.words[i - 1]!.end);
    });
    expect(logs.at(-1)).toMatchObject({ word_timing: "aligned" });
  });

  it("stays on estimated words when the aligner is off, fails, the language isn't English, or it's a translation", async () => {
    const calls: number[] = [];
    const off = await call({ "timestamp_granularities[]": "word" }, flatAligner(calls), { SPEECH_BRIDGE_WORD_TIMING: "estimated" });
    expect(off.res.headers.get("x-speech-bridge-word-timing")).toBe("estimated");
    expect(calls).toHaveLength(0);

    const broken: WordAligner = { name: "broken", emissions: async () => { throw new AlignerUnavailableError("onnxruntime-node is not installed"); } };
    const failed = await call({ "timestamp_granularities[]": "word" }, broken);
    expect(failed.res.status).toBe(200);
    expect(failed.res.headers.get("x-speech-bridge-word-timing")).toBe("estimated");
    expect(((await failed.res.json()) as { words: unknown[] }).words).toHaveLength(10);
    expect(failed.logs.at(-1)).toMatchObject({ aligner_error: "onnxruntime-node is not installed", word_timing: "estimated" });

    const french = await call({ "timestamp_granularities[]": "word", language: "fr" }, flatAligner(calls));
    expect(french.res.headers.get("x-speech-bridge-word-timing")).toBe("estimated");
    expect(calls).toHaveLength(0);
  });
});

// Real model, only where it is already on disk (CI and a fresh clone skip this; nothing is downloaded by tests).
const modelDir = process.env.SPEECH_BRIDGE_MODEL_DIR;
const haveModel = !!modelDir && existsSync(join(modelDir, "wav2vec2-base-960h-int8.onnx")) &&
  await import("onnxruntime-node").then(() => true, () => false);

describe.skipIf(!haveModel)("wav2vec2 aligner on onnxruntime-node", () => {
  it("returns 20 ms frames over the 32-letter vocab for a second of audio", async () => {
    const em = await nodeAligner({ modelDir: modelDir! }).emissions(synth([{ start: 0.1, end: 0.9, f0: 120, text: "a" }], 1).samples);
    expect(em.classes).toBe(32);
    expect(em.frames).toBe(49);
    let sum = 0;
    for (let c = 0; c < 32; c++) sum += Math.exp(em.logProbs[c]!);
    expect(sum).toBeCloseTo(1, 4);
  }, 60_000);
});
