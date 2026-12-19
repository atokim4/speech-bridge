import { afterEach, describe, expect, it } from "vitest";
import { echo, reply, sendError, sendRateLimits, startFakeRealtime, tone, type FakeRealtime, type OnResponse } from "./helpers/fake-realtime.ts";
import { makeApp } from "./helpers/app.ts";
import { FFMPEG, ffmpegDecode } from "./helpers/media.ts";

let fake: FakeRealtime | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

const body = { model: "tts-1", input: "Your order has shipped.", voice: "alloy" };

async function bridge(onResponse: OnResponse, env: Record<string, string> = {}, reject?: { status: number; body?: string;
  headers?: Record<string, string> }) {
  fake = await startFakeRealtime(onResponse, reject ? { reject } : {});
  return makeApp({ SPEECH_BRIDGE_REALTIME_URL: fake.url, SPEECH_BRIDGE_IDLE_TIMEOUT_MS: "2000", ...env });
}

const sessionOf = (f: FakeRealtime) => (f.received[0] as { session: { instructions: string; audio: { output: {
  voice: unknown; speed?: number } } } }).session;

async function sseEvents(response: Response): Promise<Array<Record<string, unknown>>> {
  const text = await response.text();
  return text.split("\n\n").filter(Boolean).map((block) => {
    expect(block.startsWith("data: ")).toBe(true);
    return JSON.parse(block.slice(6)) as Record<string, unknown>;
  });
}

describe("POST /v1/audio/speech over HTTP", () => {
  it("returns mp3 by default with the bridge headers and an exact content-length", async () => {
    const app = await bridge(echo(1));
    const res = await app.request(body);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(res.headers.get("x-speech-bridge-voice")).toBe("alloy");
    expect(res.headers.get("x-speech-bridge-model")).toBe("gpt-realtime-2.1-mini");
    expect(res.headers.get("x-speech-bridge-wer")).toBe("0.000");
    expect(res.headers.get("x-speech-bridge-attempts")).toBe("1");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Number(res.headers.get("content-length"))).toBe(bytes.length);
    expect(bytes.length).toBeGreaterThan(1000);
  });

  it.each([["wav", "audio/wav"], ["flac", "audio/flac"], ["opus", "audio/opus"], ["mp3", "audio/mpeg"], ["pcm", "audio/pcm"]])(
    "response_format %s comes back as %s", async (format, type) => {
      const app = await bridge(echo(0.5));
      const res = await app.request({ ...body, response_format: format });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(type);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (format === "pcm") expect(bytes.length).toBe(24_000);
      if (format === "wav") expect(bytes.length).toBe(24_044);
    });

  it("400s on aac with an honest message when no AAC encoder is configured", async () => {
    const app = await bridge(echo());
    const res = await app.request({ ...body, response_format: "aac" });
    expect(res.status).toBe(400);
    const json = await res.json() as { error: Record<string, unknown> };
    expect(json.error).toMatchObject({ type: "invalid_request_error", param: "response_format", code: "unsupported_value" });
    expect(String(json.error.message)).toContain("WITH_FFMPEG=1");
    expect(fake!.requests).toHaveLength(0); // refused before spending a Realtime call
  });

  it.skipIf(!FFMPEG)("serves aac through ffmpeg when SPEECH_BRIDGE_FFMPEG is set", async () => {
    const app = await bridge(echo(2), { SPEECH_BRIDGE_FFMPEG: FFMPEG! });
    const res = await app.request({ ...body, response_format: "aac" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/aac");
    const decoded = ffmpegDecode(new Uint8Array(await res.arrayBuffer()));
    expect(Math.abs(decoded.length - 48_000) / 48_000).toBeLessThan(0.05);
  });

  it("401s without an Authorization header and never opens a socket", async () => {
    const app = await bridge(echo());
    const res = await app.request(body, { headers: { authorization: "" } });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("didn't provide an API key");
    expect(fake!.requests).toHaveLength(0);
  });

  it.each([
    [{ ...body, speed: 5 }, "speed"],
    [{ ...body, input: "x".repeat(4097) }, "input"],
    [{ ...body, response_format: "ogg" }, "response_format"],
    [{ model: "tts-1", input: "x" }, "voice"],
    [{ ...body, model: "whisper-1" }, "model"],
  ])("400s with an OpenAI-shaped error for %j", async (bad, param) => {
    const app = await bridge(echo());
    const res = await app.request(bad);
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    const json = await res.json() as { error: { type: string; param: string } };
    expect(json.error.type).toBe("invalid_request_error");
    expect(json.error.param).toBe(param);
  });

  it("400s on a body that isn't JSON and 413s on an oversized one", async () => {
    const app = await bridge(echo());
    expect((await app.request("{oops")).status).toBe(400);
    expect((await app.request(JSON.stringify({ ...body, input: "x".repeat(300_000) }))).status).toBe(413);
  });

  it("swaps nova for coral, says so in headers, and sends coral to Realtime", async () => {
    const app = await bridge(echo());
    const res = await app.request({ ...body, voice: "nova" });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-speech-bridge-voice")).toBe("coral");
    expect(res.headers.get("x-speech-bridge-voice-substituted")).toBe("nova->coral");
    expect(sessionOf(fake!).audio.output.voice).toBe("coral");
  });

  it("honours SPEECH_BRIDGE_VOICE_MAP and the error policy", async () => {
    let app = await bridge(echo(), { SPEECH_BRIDGE_VOICE_MAP: "onyx=ash" });
    expect((await app.request({ ...body, voice: "onyx" })).headers.get("x-speech-bridge-voice")).toBe("ash");
    await fake!.close();
    app = await bridge(echo(), { SPEECH_BRIDGE_VOICE_POLICY: "error" });
    const res = await app.request({ ...body, voice: "fable" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("voice_not_available");
  });

  it("puts instructions into the session as delivery notes", async () => {
    const app = await bridge(echo());
    await (await app.request({ ...body, model: "gpt-4o-mini-tts", instructions: "Cheerful, a bit fast." })).arrayBuffer();
    expect(sessionOf(fake!).instructions).toContain("Delivery: Cheerful, a bit fast.");
  });

  it("sends speed 1.2 to Realtime and time-stretches 3.0 with WSOLA (half the length after Realtime's 1.5)", async () => {
    let app = await bridge(echo(1));
    await (await app.request({ ...body, speed: 1.2, response_format: "pcm" })).arrayBuffer();
    expect(sessionOf(fake!).audio.output.speed).toBe(1.2);
    await fake!.close();
    app = await bridge(echo(1));
    const res = await app.request({ ...body, speed: 3, response_format: "pcm" });
    expect(res.headers.get("x-speech-bridge-time-stretch")).toBe("2.000");
    expect(sessionOf(fake!).audio.output.speed).toBe(1.5);
    expect((await res.arrayBuffer()).byteLength).toBe(24_000); // 1 s of stub audio at 2x = 12000 samples
  });

  it("splits a 4096-character input into pieces on one socket and joins the audio in order", async () => {
    const app = await bridge((ws, { n, text }) => reply(ws, tone(0.1, 200 + n * 100), text), { SPEECH_BRIDGE_MAX_CHUNK_CHARS: "1200" });
    const input = Array.from({ length: 200 }, (_, i) => `Line ${i} of the report.`).join(" ").slice(0, 4096);
    const res = await app.request({ ...body, input, response_format: "pcm" });
    expect(res.status).toBe(200);
    const pieces = Number(res.headers.get("x-speech-bridge-pieces"));
    expect(pieces).toBe(4);
    expect(fake!.connections).toBe(1);
    expect((await res.arrayBuffer()).byteLength).toBe(pieces * 2400 * 2);
  });

  it("maps tts-1-hd to another Realtime model when configured", async () => {
    const app = await bridge(echo(), { SPEECH_BRIDGE_MODEL_MAP: "tts-1-hd=gpt-realtime-2.1" });
    const res = await app.request({ ...body, model: "tts-1-hd" });
    expect(res.headers.get("x-speech-bridge-model")).toBe("gpt-realtime-2.1");
    expect(fake!.requests[0]!.url).toBe("/v1/realtime?model=gpt-realtime-2.1");
  });

  it("forwards Authorization, OpenAI-Organization and OpenAI-Project, and nothing else", async () => {
    const app = await bridge(echo());
    await (await app.request(body, { headers: { "openai-organization": "org_1", "openai-project": "proj_1",
      cookie: "session=1", "x-custom": "y" } })).arrayBuffer();
    const headers = fake!.requests[0]!.headers;
    expect(headers.authorization).toBe("Bearer sk-test-123");
    expect(headers["openai-organization"]).toBe("org_1");
    expect(headers["openai-project"]).toBe("proj_1");
    expect(headers.cookie).toBeUndefined();
    expect(headers["x-custom"]).toBeUndefined();
  });

  it("passes a Realtime handshake 401 through unchanged", async () => {
    const upstream = JSON.stringify({ error: { message: "Incorrect API key provided: sk-test***123.", type: "invalid_request_error",
      param: null, code: "invalid_api_key" } });
    const app = await bridge(echo(), {}, { status: 401, body: upstream, headers: { "x-request-id": "req_abc" } });
    const res = await app.request(body);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(upstream);
    expect(res.headers.get("x-request-id")).toBe("req_abc");
  });

  it("passes a handshake 429 through with retry-after", async () => {
    const app = await bridge(echo(), {}, { status: 429, body: JSON.stringify({ error: { message: "Rate limit", type: "requests",
      param: null, code: "rate_limit_exceeded" } }), headers: { "retry-after": "12" } });
    const res = await app.request(body);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("12");
  });

  it("wraps a non-JSON handshake error in the OpenAI envelope", async () => {
    const app = await bridge(echo(), {}, { status: 503, body: "upstream overloaded" });
    const res = await app.request(body);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { message: "upstream overloaded", type: "server_error" } });
  });

  it("turns an in-session rate limit into 429 + retry-after from rate_limits.updated", async () => {
    const app = await bridge((ws) => {
      sendRateLimits(ws, 3.5);
      sendError(ws, { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Too many requests" });
    });
    const res = await app.request(body);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("4");
    expect(await res.json()).toMatchObject({ error: { code: "rate_limit_exceeded" } });
  });

  it("502s with an OpenAI-shaped body on an incomplete response", async () => {
    const app = await bridge((ws, { text }) => reply(ws, tone(0.1), text, { status: "incomplete", reason: "content_filter" }));
    const res = await app.request(body);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { type: "server_error", code: "response_incomplete" } });
  });

  it("504s when Realtime goes quiet", async () => {
    const app = await bridge(() => {}, { SPEECH_BRIDGE_IDLE_TIMEOUT_MS: "100" });
    expect((await app.request(body)).status).toBe(504);
  });

  it("retries a drifted read and reports the attempt count", async () => {
    const app = await bridge((ws, { n, text }) => reply(ws, tone(0.2), n === 0 ? "Sure, I can help you with that today." : text));
    const res = await app.request(body);
    expect(res.headers.get("x-speech-bridge-attempts")).toBe("2");
    expect(res.headers.get("x-speech-bridge-wer")).toBe("0.000");
  });

  it("logs one line per request without the input text or the key", async () => {
    const app = await bridge(echo());
    const secret = "Patient Jane has an appointment at 4pm.";
    await (await app.request({ ...body, input: secret })).arrayBuffer();
    expect(app.logs).toHaveLength(1);
    const line = JSON.stringify(app.logs[0]);
    expect(line).not.toContain("Jane");
    expect(line).not.toContain("sk-test");
    expect(app.logs[0]).toMatchObject({ status: 200, model: "tts-1", voice: "alloy", chars: secret.length, route: "realtime" });
  });
});

describe("streaming", () => {
  it("stream_format=audio sends bytes before the response is done", async () => {
    let finish!: () => void;
    const app = await bridge((ws, { text }) => {
      ws.send(JSON.stringify({ type: "response.output_audio.delta", delta: tone(0.2).toString("base64") }));
      finish = () => reply(ws, tone(0.2), text);
    });
    const res = await app.request({ ...body, response_format: "pcm", stream_format: "audio" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBeNull();
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value!.length).toBe(9600); // the first delta, while the server is still "speaking"
    finish();
    let rest = 0;
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += r.value.length;
    expect(rest).toBe(9600);
  });

  it("streams wav with an unknown-length header that ffmpeg still reads", async () => {
    const app = await bridge(echo(1), { SPEECH_BRIDGE_STREAM_DEFAULT: "stream" });
    const res = await app.request({ ...body, response_format: "wav" });
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(new DataView(bytes.buffer).getUint32(40, true)).toBe(0xffffffff);
    if (FFMPEG) expect(ffmpegDecode(bytes).length).toBe(24_000);
  });

  it("still returns a real status when the stream fails before the first byte", async () => {
    const app = await bridge((ws) => sendError(ws, { type: "invalid_request_error", code: "invalid_value", message: "bad voice" }));
    const res = await app.request({ ...body, stream_format: "audio" });
    expect(res.status).toBe(400);
  });

  it("cuts the body off when the stream fails after the first byte", async () => {
    const app = await bridge((ws) => {
      ws.send(JSON.stringify({ type: "response.output_audio.delta", delta: tone(0.1).toString("base64") }));
      setTimeout(() => ws.close(1011, "gone"), 20);
    });
    const res = await app.request({ ...body, response_format: "pcm", stream_format: "audio" });
    expect(res.status).toBe(200);
    await expect(res.arrayBuffer()).rejects.toThrow();
  });

  it("stream_format=sse emits speech.audio.delta events and a speech.audio.done with usage", async () => {
    const app = await bridge((ws, { text }) => reply(ws, tone(1), text, { usage: { input_tokens: 7, output_tokens: 50,
      total_tokens: 57 } }));
    const res = await app.request({ ...body, model: "gpt-4o-mini-tts", stream_format: "sse", response_format: "wav" });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const events = await sseEvents(res);
    const deltas = events.filter((e) => e.type === "speech.audio.delta");
    expect(deltas.length).toBeGreaterThan(1);
    expect(events.at(-1)).toEqual({ type: "speech.audio.done", usage: { input_tokens: 7, output_tokens: 50, total_tokens: 57 } });
    const audio = Buffer.concat(deltas.map((e) => Buffer.from(String(e.audio), "base64")));
    expect(audio.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(audio.length).toBe(44 + 48_000);
  });

  it("sse ends with an error event when Realtime fails mid-stream", async () => {
    const app = await bridge((ws) => {
      ws.send(JSON.stringify({ type: "response.output_audio.delta", delta: tone(0.1).toString("base64") }));
      setTimeout(() => sendError(ws, { type: "server_error", code: "server_error", message: "boom" }), 20);
    });
    const res = await app.request({ ...body, stream_format: "sse", response_format: "pcm" });
    const events = await sseEvents(res);
    expect(events[0]!.type).toBe("speech.audio.delta");
    expect(events.at(-1)).toMatchObject({ type: "error", error: { type: "server_error", message: "Realtime error: boom" } });
  });

  it("closes the Realtime socket when the client goes away", async () => {
    let closed = false;
    const app = await bridge((ws) => {
      ws.on("close", () => {
        closed = true;
      });
      ws.send(JSON.stringify({ type: "response.output_audio.delta", delta: tone(0.1).toString("base64") }));
    });
    const res = await app.request({ ...body, response_format: "pcm", stream_format: "audio" });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toBe(true);
  });
});

describe("other paths", () => {
  it("serves /healthz", async () => {
    const app = makeApp({});
    const res = await app.fetch(new Request("http://bridge.test/healthz"));
    expect(await res.json()).toEqual({ ok: true, version: "0.1.0" });
  });

  it("404s outside /v1 with an OpenAI-shaped error", async () => {
    const app = makeApp({});
    const res = await app.fetch(new Request("http://bridge.test/nope"));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "unknown_url" } });
  });
});
