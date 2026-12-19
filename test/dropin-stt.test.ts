import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI, { toFile } from "openai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startBridgeProcess } from "./helpers/server.ts";
import { pitchTranscriber, startFakeOpenAI, synth, wavOf, type Utterance } from "./helpers/stt.ts";

/** whisper-1 callers keep their SDK code; only the base URL points at the bridge (upstream = local gpt-transcribe stub). */
const SPEECH: Utterance[] = [
  { start: 0.5, end: 2.2, f0: 120, text: "Subtitles still work." },
  { start: 3.1, end: 5.4, f0: 200, text: "Even after February." },
];
const wav = wavOf(synth(SPEECH, 6.2));
let stub: Awaited<ReturnType<typeof startFakeOpenAI>>;
let bridge: Awaited<ReturnType<typeof startBridgeProcess>>;
const dir = mkdtempSync(join(tmpdir(), "sb-dropin-"));
const wavPath = join(dir, "talk.wav");

beforeAll(async () => {
  writeFileSync(wavPath, wav);
  const transcriber = pitchTranscriber(SPEECH);
  stub = await startFakeOpenAI((req) => req.url === "/v1/chat/completions"
    ? { body: { choices: [{ message: { content: JSON.stringify({ translations: SPEECH.map((s) => s.text) }) } }] } }
    : transcriber(req));
  bridge = await startBridgeProcess({ SPEECH_BRIDGE_UPSTREAM: stub.url });
}, 20_000);

afterAll(async () => {
  await bridge?.stop();
  await stub?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("openai npm SDK: audio.transcriptions / translations, only baseURL changed", () => {
  const client = () => new OpenAI({ apiKey: "sk-test-node", baseURL: `${bridge.base}/v1`, maxRetries: 0 });

  it("verbose_json with segment + word granularities parses into the SDK's types", async () => {
    const result = await client().audio.transcriptions.create({
      model: "whisper-1", file: await toFile(wav, "talk.wav"), response_format: "verbose_json",
      timestamp_granularities: ["segment", "word"],
    });
    expect(result.language).toBe("english");
    expect(result.segments!.map((s) => s.text.trim())).toEqual(SPEECH.map((s) => s.text));
    expect(result.segments![1]!.start).toBeCloseTo(3.1, 1);
    expect(result.words!.map((w) => w.word)).toEqual(["Subtitles", "still", "work", "Even", "after", "February"]);
    expect(stub.seen.at(-1)!.headers.authorization).toBe("Bearer sk-test-node");
  });

  it("srt, vtt and text come back as strings", async () => {
    const srt = await client().audio.transcriptions.create({ model: "whisper-1", file: await toFile(wav, "talk.wav"), response_format: "srt" });
    expect(typeof srt).toBe("string");
    expect(srt).toContain("00:00:03,");
    const vtt = await client().audio.transcriptions.create({ model: "whisper-1", file: await toFile(wav, "talk.wav"), response_format: "vtt" });
    expect(String(vtt).startsWith("WEBVTT")).toBe(true);
    const text = await client().audio.transcriptions.create({ model: "gpt-4o-mini-transcribe", file: await toFile(wav, "talk.wav"), response_format: "text" });
    expect(String(text).trim().length).toBeGreaterThan(0);
  });

  it("translations.create verbose_json keeps the segments", async () => {
    const result = await client().audio.translations.create({ model: "whisper-1", file: await toFile(wav, "talk.wav"), response_format: "verbose_json" });
    expect((result as unknown as { segments: unknown[] }).segments).toHaveLength(2);
  });

  it("a bad combination is the SDK's BadRequestError with param", async () => {
    const error = await client().audio.transcriptions.create({ model: "whisper-1", file: await toFile(wav, "talk.wav"),
      response_format: "srt", timestamp_granularities: ["word"] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpenAI.BadRequestError);
    expect((error as InstanceType<typeof OpenAI.BadRequestError>).param).toBe("timestamp_granularities");
  });
});

const python = process.env.PYTHON ?? "python3";
const pythonHasOpenAI = await new Promise<boolean>((resolve) => {
  execFile(python, ["-c", "import openai"], (error) => resolve(!error));
});

describe.skipIf(!pythonHasOpenAI)("openai Python SDK: transcriptions / translations, only base_url changed", () => {
  it("verbose_json objects, srt/vtt/text strings, translation verbose and BadRequestError", async () => {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(python, ["test/dropin/python_stt_check.py", bridge.base, wavPath], { timeout: 30_000 }, (error, out, err) =>
        error ? reject(new Error(`${error.message}\n${err}`)) : resolve(out));
    });
    const r = JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, any>;
    expect(r.verbose_type).toBe("TranscriptionVerbose");
    expect(r.language).toBe("english");
    expect(r.segments).toHaveLength(2);
    expect(r.segments[0][3]).toBe(" Subtitles still work.");
    expect(typeof r.segments[0][4]).toBe("number");
    expect(r.words).toHaveLength(6);
    expect(r.srt).toMatch(/^1\n00:00:00,\d{3} --> /);
    expect(r.vtt.startsWith("WEBVTT")).toBe(true);
    // text is one whole-file call; the pitch stub answers that with the loudest utterance
    expect(r.text).toMatch(/^(Subtitles still work|Even after February)\.\n$/);
    expect(r.translation_type).toBe("TranslationVerbose");
    expect(r.translation_segments).toBe(2);
    expect(r.bad_request).toEqual({ status: 400, param: "timestamp_granularities" });
  }, 40_000);
});

if (!pythonHasOpenAI) {
  describe("openai Python SDK (stt)", () => {
    it.skip(`skipped: ${python} can't import openai (pip install openai, or set PYTHON)`, () => {});
  });
}
