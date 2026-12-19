import { execFile } from "node:child_process";
import OpenAI from "openai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { echo, startFakeRealtime, type FakeRealtime } from "./helpers/fake-realtime.ts";
import { startBridgeProcess } from "./helpers/server.ts";

/**
 * The drop-in promise: an app that uses the official SDKs changes only the base URL. These tests run the real
 * server process and the unmodified SDK calls against it (Realtime is the local stub).
 */
let fake: FakeRealtime;
let bridge: Awaited<ReturnType<typeof startBridgeProcess>>;

beforeAll(async () => {
  fake = await startFakeRealtime(echo(1));
  bridge = await startBridgeProcess({ SPEECH_BRIDGE_REALTIME_URL: fake.url, SPEECH_BRIDGE_OTHER_PATHS: "off" });
}, 20_000);

afterAll(async () => {
  await bridge?.stop();
  await fake?.close();
});

describe("openai npm SDK, only baseURL changed", () => {
  const client = () => new OpenAI({ apiKey: "sk-test-node", baseURL: `${bridge.base}/v1`, maxRetries: 0 });

  it("audio.speech.create returns an mp3 the SDK hands back as a Response", async () => {
    const response = await client().audio.speech.create({ model: "tts-1", voice: "alloy", input: "Your order has shipped." });
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes[0]).toBe(0xff); // MPEG frame sync (no ID3 tag)
    expect(bytes.length).toBeGreaterThan(2000);
    expect(fake.requests.at(-1)!.headers.authorization).toBe("Bearer sk-test-node");
  });

  it.each(["wav", "flac", "opus", "pcm"] as const)("response_format %s", async (format) => {
    const response = await client().audio.speech.create({ model: "gpt-4o-mini-tts", voice: "onyx", input: "Hi.",
      response_format: format, instructions: "Friendly." });
    expect(response.headers.get("x-speech-bridge-voice")).toBe("cedar");
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(500);
  });

  it("stream_format sse works through the SDK's raw response", async () => {
    const response = await client().audio.speech.create({ model: "gpt-4o-mini-tts", voice: "marin", input: "Hi.",
      stream_format: "sse", response_format: "pcm" });
    const text = await response.text();
    expect(text).toContain("speech.audio.delta");
    expect(text).toContain("speech.audio.done");
  });

  it("surfaces bridge validation as the SDK's typed BadRequestError", async () => {
    const error = await client().audio.speech.create({ model: "tts-1", voice: "alloy", input: "x", speed: 9 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpenAI.BadRequestError);
    expect((error as InstanceType<typeof OpenAI.BadRequestError>).param).toBe("speed");
  });

  it("surfaces a missing key as AuthenticationError", async () => {
    const res = await fetch(`${bridge.base}/v1/audio/speech`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "tts-1", voice: "alloy", input: "x" }) });
    expect(res.status).toBe(401);
  });
});

const python = process.env.PYTHON ?? "python3";
const pythonHasOpenAI = await new Promise<boolean>((resolve) => {
  execFile(python, ["-c", "import openai"], (error) => resolve(!error));
});

describe.skipIf(!pythonHasOpenAI)("openai Python SDK, only base_url changed", () => {
  it("speech.create (mp3, wav), with_streaming_response and BadRequestError all behave", async () => {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(python, ["test/dropin/python_sdk_check.py", bridge.base], { timeout: 30_000 }, (error, out, err) =>
        error ? reject(new Error(`${error.message}\n${err}`)) : resolve(out));
    });
    const result = JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
    expect(result).toMatchObject({
      content_type: "audio/mpeg", wav_riff: "RIFF", wav_voice: "coral", stream_bytes: 48_000,
      bad_request: { status: 400, param: "speed" },
    });
    expect(String(result.mp3_head).startsWith("ff")).toBe(true);
    expect(Number(result.mp3_bytes)).toBeGreaterThan(2000);
    expect(fake.requests.at(-1)!.headers.authorization).toBe("Bearer sk-test-python");
  }, 40_000);
});

if (!pythonHasOpenAI) {
  describe("openai Python SDK", () => {
    it.skip(`skipped: ${python} can't import openai (pip install openai, or set PYTHON)`, () => {});
  });
}
