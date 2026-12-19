import { afterEach, describe, expect, it } from "vitest";
import { BridgeError, UpstreamHttpError } from "../src/errors.ts";
import { connectNode } from "../src/realtime/node-socket.ts";
import { mapRealtimeError, READ_ALOUD_INSTRUCTIONS, runSpeechSession, type SessionOptions } from "../src/realtime/session.ts";
import { echo, reply, sendError, sendRateLimits, startFakeRealtime, tone, type FakeRealtime, type OnResponse } from "./helpers/fake-realtime.ts";

let fake: FakeRealtime | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

async function run(onResponse: OnResponse, overrides: Partial<SessionOptions> = {}, reject?: { status: number; body?: string;
  headers?: Record<string, string> }) {
  fake = await startFakeRealtime(onResponse, reject ? { reject } : {});
  const audio: Int16Array[] = [];
  const result = runSpeechSession({
    connect: connectNode, url: fake.url, model: "gpt-realtime-2.1-mini", headers: { Authorization: "Bearer sk-test" },
    pieces: ["Your order has shipped."], voice: "marin", timeoutMs: 5000, idleTimeoutMs: 2000,
    onAudio: (pcm) => audio.push(pcm), ...overrides,
  });
  return { result, audio };
}

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).not.toBeNull();
  return error as BridgeError;
}

describe("Realtime session", () => {
  it("sends session.update then one out-of-band response.create per piece, and returns the PCM", async () => {
    const { result, audio } = await run(echo(0.25), { pieces: ["One.", "Two."], style: "Calm.", speed: 1.2 });
    const out = await result;
    expect(out.pieces.map((p) => p.transcript)).toEqual(["One.", "Two."]);
    expect(out.usage).toEqual({ input_tokens: 20, output_tokens: 40, total_tokens: 60 });
    const samples = audio.reduce((n, a) => n + a.length, 0);
    expect(samples).toBe(2 * 6000);

    const req = fake!.requests[0]!;
    expect(req.url).toBe("/v1/realtime?model=gpt-realtime-2.1-mini");
    expect(req.headers.authorization).toBe("Bearer sk-test");
    expect(fake!.received[0]).toEqual({
      type: "session.update",
      session: {
        type: "realtime", output_modalities: ["audio"], instructions: `${READ_ALOUD_INSTRUCTIONS}\n\nDelivery: Calm.`,
        audio: { input: { turn_detection: null }, output: { format: { type: "audio/pcm", rate: 24_000 }, voice: "marin", speed: 1.2 } },
      },
    });
    expect(fake!.received[1]).toEqual({
      type: "response.create",
      response: { conversation: "none", output_modalities: ["audio"], metadata: { piece: "0" },
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "One." }] }] },
    });
    expect(fake!.received).toHaveLength(3);
  });

  it("decodes little-endian PCM16 exactly, including negative samples", async () => {
    const pcm = Buffer.alloc(8);
    [0, -1, 32767, -32768].forEach((v, i) => pcm.writeInt16LE(v, i * 2));
    const { result, audio } = await run((ws, { text }) => reply(ws, pcm, text));
    await result;
    expect([...audio[0]!]).toEqual([0, -1, 32767, -32768]);
  });

  it("sends a custom voice id as an object", async () => {
    const { result } = await run(echo(), { voice: { id: "voice_1234" } });
    await result;
    const update = fake!.received[0] as { session: { audio: { output: { voice: unknown } } } };
    expect(update.session.audio.output.voice).toEqual({ id: "voice_1234" });
  });

  it("rejects with 502 response_incomplete when the response ends incomplete", async () => {
    const { result } = await run((ws, { text }) => reply(ws, tone(0.1), text, { status: "incomplete", reason: "max_output_tokens" }));
    const error = await failure(result);
    expect(error).toMatchObject({ status: 502, code: "response_incomplete" });
    expect(error.message).toContain("max_output_tokens");
  });

  it("maps a failed response's error (rate limit) to a 429 with retry-after", async () => {
    const { result } = await run((ws, { text }) => {
      sendRateLimits(ws, 7.2);
      reply(ws, tone(0.1), text, { status: "failed", error: { type: "rate_limit_error", code: "rate_limit_exceeded",
        message: "Rate limit reached for requests" } });
    });
    const error = await failure(result);
    expect(error).toMatchObject({ status: 429, code: "rate_limit_exceeded" });
    expect(error.headers["retry-after"]).toBe("8");
  });

  it.each([
    [{ type: "invalid_request_error", code: "invalid_api_key", message: "Incorrect API key provided" }, 401],
    [{ type: "invalid_request_error", code: "insufficient_quota", message: "You exceeded your current quota" }, 429],
    [{ type: "invalid_request_error", code: "invalid_value", message: "Invalid voice", param: "session.audio.output.voice" }, 400],
    [{ type: "server_error", code: "server_error", message: "boom" }, 502],
  ])("maps an error event %j to HTTP %s", async (errorEvent, status) => {
    const { result } = await run((ws) => sendError(ws, errorEvent));
    const error = await failure(result);
    expect(error).toBeInstanceOf(BridgeError);
    expect(error.status).toBe(status);
    if (status === 400) expect(error.param).toBe("session.audio.output.voice");
  });

  it("rejects with 502 realtime_closed when the socket closes mid-response", async () => {
    const { result } = await run((ws) => {
      ws.send(JSON.stringify({ type: "response.created", response: { id: "r", status: "in_progress" } }));
      ws.close(1011, "upstream hiccup");
    });
    const error = await failure(result);
    expect(error).toMatchObject({ status: 502, code: "realtime_closed" });
    expect(error.message).toContain("1011");
  });

  it("rejects with 504 when the server goes quiet (idle timeout)", async () => {
    const { result } = await run(() => {}, { idleTimeoutMs: 150 });
    const error = await failure(result);
    expect(error).toMatchObject({ status: 504, code: "realtime_timeout" });
    expect(error.message).toContain("went quiet");
  });

  it("rejects with 504 on the overall deadline even if events keep trickling", async () => {
    const { result } = await run((ws) => {
      const timer = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: "rate_limits.updated",
        rate_limits: [] })), 20);
      ws.on("close", () => clearInterval(timer));
    }, { timeoutMs: 250, idleTimeoutMs: 1000 });
    const error = await failure(result);
    expect(error).toMatchObject({ status: 504 });
    expect(error.message).toContain("did not finish within 250 ms");
  });

  it("rejects with 502 no_audio when a response completes silently", async () => {
    const { result } = await run((ws, { text }) => reply(ws, Buffer.alloc(0), text));
    expect(await failure(result)).toMatchObject({ status: 502, code: "no_audio" });
  });

  it("rejects a frame that isn't JSON", async () => {
    const { result } = await run((ws) => ws.send("not json"));
    expect(await failure(result)).toMatchObject({ status: 502, code: "bad_frame" });
  });

  it("rejects an odd-length audio delta", async () => {
    const { result } = await run((ws) => ws.send(JSON.stringify({ type: "response.output_audio.delta",
      delta: Buffer.from([1, 2, 3]).toString("base64") })));
    expect(await failure(result)).toMatchObject({ status: 502, code: "bad_audio" });
  });

  it("passes a handshake 401 through as UpstreamHttpError with its body", async () => {
    const body = JSON.stringify({ error: { message: "Incorrect API key provided: sk-test.", type: "invalid_request_error",
      param: null, code: "invalid_api_key" } });
    const { result } = await run(() => {}, {}, { status: 401, body, headers: { "x-request-id": "req_1" } });
    const error = await failure(result) as unknown as UpstreamHttpError;
    expect(error).toBeInstanceOf(UpstreamHttpError);
    expect(error.status).toBe(401);
    expect(error.bodyText).toBe(body);
    expect(error.headers["x-request-id"]).toBe("req_1");
  });

  it("passes a handshake 429 through with retry-after", async () => {
    const { result } = await run(() => {}, {}, { status: 429, body: "{}", headers: { "retry-after": "20" } });
    const error = await failure(result) as unknown as UpstreamHttpError;
    expect(error.status).toBe(429);
    expect(error.headers["retry-after"]).toBe("20");
  });

  it("502s with realtime_unreachable when nothing listens", async () => {
    const error = await failure(runSpeechSession({
      connect: connectNode, url: "ws://127.0.0.1:1/v1/realtime", model: "m", headers: {}, pieces: ["x"], voice: "marin",
      timeoutMs: 2000, idleTimeoutMs: 1000, onAudio: () => {},
    }));
    expect(error).toMatchObject({ status: 502, code: "realtime_unreachable" });
  });

  it("stops and closes the socket when the caller aborts", async () => {
    const abort = new AbortController();
    const { result } = await run(() => setTimeout(() => abort.abort(), 50), { signal: abort.signal });
    expect(await failure(result)).toMatchObject({ status: 499, code: "client_closed" });
  });

  it("retries a piece whose transcript drifted, and drops the drifted audio", async () => {
    const { result, audio } = await run((ws, { n, text }) =>
      n === 0 ? reply(ws, tone(0.5, 200), `Sure! Here you go: ${text} Anything else I can help with?`) : reply(ws, tone(0.25), text),
    { fidelity: { maxWer: 0.34, retries: 1 } });
    const out = await result;
    expect(out.pieces[0]).toMatchObject({ attempts: 2, wer: 0 });
    expect(audio.reduce((n, a) => n + a.length, 0)).toBe(6000); // only the retry's audio
    expect(out.usage.total_tokens).toBe(60); // both attempts are billed, so both are counted
  });

  it("keeps the last attempt when retries run out, and reports its WER", async () => {
    const { result } = await run((ws, { text }) => reply(ws, tone(0.1), `Of course. ${text}`),
      { fidelity: { maxWer: 0.1, retries: 1 } });
    const out = await result;
    expect(out.pieces[0]!.attempts).toBe(2);
    expect(out.pieces[0]!.wer).toBeCloseTo(2 / 4);
  });

  it("streams audio as it arrives when the transcript check is off", async () => {
    let seenBeforeDone = 0;
    fake = await startFakeRealtime((ws, { text }) => reply(ws, tone(1), text, { chunk: 2400 }));
    await runSpeechSession({
      connect: connectNode, url: fake.url, model: "m", headers: {}, pieces: ["Hi."], voice: "marin", timeoutMs: 5000,
      idleTimeoutMs: 2000, onAudio: () => seenBeforeDone++,
    });
    expect(seenBeforeDone).toBe(20);
  });
});

describe("mapRealtimeError", () => {
  it("defaults retry-after to 1 second when no rate-limit event came", () => {
    expect(mapRealtimeError({ type: "rate_limit_error", message: "slow down" }, null).headers["retry-after"]).toBe("1");
  });
  it("gives a message even when the server didn't", () => {
    expect(mapRealtimeError({}, null).message).toContain("no message");
  });
});
