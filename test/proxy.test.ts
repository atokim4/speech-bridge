import { afterEach, describe, expect, it } from "vitest";
import { makeApp } from "./helpers/app.ts";
import { echo, startFakeRealtime, type FakeRealtime } from "./helpers/fake-realtime.ts";
import { startFakeUpstream } from "./helpers/fake-upstream.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function upstream(handler: Parameters<typeof startFakeUpstream>[0]) {
  const server = await startFakeUpstream(handler);
  cleanups.push(server.close);
  return server;
}

async function realtime(): Promise<FakeRealtime> {
  const fake = await startFakeRealtime(echo());
  cleanups.push(fake.close);
  return fake;
}

const auth = { authorization: "Bearer sk-test-123" };

describe("other /v1 paths (so the bridge can be the whole base_url)", () => {
  it("proxies GET /v1/models with the caller's key and query string", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_9" });
      res.end(JSON.stringify({ object: "list", data: [] }));
    });
    const app = makeApp({ SPEECH_BRIDGE_UPSTREAM: up.url });
    const res = await app.fetch(new Request("http://bridge.test/v1/models?limit=2", { headers: auth }));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("req_9");
    expect(await res.json()).toEqual({ object: "list", data: [] });
    expect(up.seen[0]).toMatchObject({ method: "GET", url: "/v1/models?limit=2" });
    expect(up.seen[0]!.headers.authorization).toBe("Bearer sk-test-123");
    expect(up.seen[0]!.headers.host).not.toBe("bridge.test");
  });

  it("proxies a POST body and streams an SSE answer through untouched", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {\"a\":1}\n\n");
      setTimeout(() => res.end("data: [DONE]\n\n"), 30);
    });
    const app = makeApp({ SPEECH_BRIDGE_UPSTREAM: up.url });
    const payload = JSON.stringify({ model: "gpt-6.1", stream: true, messages: [] });
    const res = await app.fetch(new Request("http://bridge.test/v1/chat/completions", { method: "POST",
      headers: { ...auth, "content-type": "application/json" }, body: payload }));
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe("data: {\"a\":1}\n\ndata: [DONE]\n\n");
    expect(up.seen[0]!.body).toBe(payload);
  });

  it("passes upstream errors through with their status", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "nope", type: "invalid_request_error", param: null, code: "model_not_found" } }));
    });
    const app = makeApp({ SPEECH_BRIDGE_UPSTREAM: up.url });
    const res = await app.fetch(new Request("http://bridge.test/v1/models/x", { headers: auth }));
    expect(res.status).toBe(404);
  });

  it("307s to the upstream in redirect mode", async () => {
    const app = makeApp({ SPEECH_BRIDGE_OTHER_PATHS: "redirect", SPEECH_BRIDGE_UPSTREAM: "https://api.openai.com" });
    const res = await app.fetch(new Request("http://bridge.test/v1/embeddings?x=1", { method: "POST", body: "{}" }));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://api.openai.com/v1/embeddings?x=1");
  });

  it("404s other paths in off mode", async () => {
    const app = makeApp({ SPEECH_BRIDGE_OTHER_PATHS: "off" });
    const res = await app.fetch(new Request("http://bridge.test/v1/models"));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "unknown_url" } });
  });

  it("502s when the upstream is unreachable", async () => {
    const app = makeApp({ SPEECH_BRIDGE_UPSTREAM: "http://127.0.0.1:1" });
    const res = await app.fetch(new Request("http://bridge.test/v1/models", { headers: auth }));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: "upstream_unreachable" } });
  });
});

describe("route upstream-first (zero change before Jan 6, automatic switch after)", () => {
  const speech = (app: ReturnType<typeof makeApp>) => app.request({ model: "tts-1", input: "Hi there.", voice: "alloy" });

  it("returns the real endpoint's audio while it still works", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(200, { "content-type": "audio/mpeg" });
      res.end(Buffer.from("ID3-real-endpoint"));
    });
    const rt = await realtime();
    const app = makeApp({ SPEECH_BRIDGE_UPSTREAM: up.url, SPEECH_BRIDGE_REALTIME_URL: rt.url, SPEECH_BRIDGE_ROUTE: "upstream-first" });
    const res = await speech(app);
    expect(await res.text()).toBe("ID3-real-endpoint");
    expect(rt.connections).toBe(0);
    expect(app.logs[0]).toMatchObject({ route: "upstream" });
  });

  it.each([
    [404, { code: "model_not_found", param: null }],
    [410, { code: null, param: null }],
    [400, { code: "invalid_value", param: "model" }],
  ])("falls back to Realtime when upstream answers %s %j", async (status, error) => {
    const up = await upstream((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "The model `tts-1` has been deprecated", type: "invalid_request_error", ...error } }));
    });
    const rt = await realtime();
    const app = makeApp({ SPEECH_BRIDGE_UPSTREAM: up.url, SPEECH_BRIDGE_REALTIME_URL: rt.url, SPEECH_BRIDGE_ROUTE: "upstream-first" });
    const res = await speech(app);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-speech-bridge-model")).toBe("gpt-realtime-2.1-mini");
    expect(rt.connections).toBe(1);
  });

  it("does not fall back on a 401 (a bad key is a bad key everywhere)", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Incorrect API key", type: "invalid_request_error", param: null, code: "invalid_api_key" } }));
    });
    const rt = await realtime();
    const app = makeApp({ SPEECH_BRIDGE_UPSTREAM: up.url, SPEECH_BRIDGE_REALTIME_URL: rt.url, SPEECH_BRIDGE_ROUTE: "upstream-first" });
    expect((await speech(app)).status).toBe(401);
    expect(rt.connections).toBe(0);
  });

  it("does not fall back on a 400 about another param", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad", type: "invalid_request_error", param: "voice", code: "invalid_value" } }));
    });
    const rt = await realtime();
    const app = makeApp({ SPEECH_BRIDGE_UPSTREAM: up.url, SPEECH_BRIDGE_REALTIME_URL: rt.url, SPEECH_BRIDGE_ROUTE: "upstream-first" });
    const res = await speech(app);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { param: "voice" } });
  });
});
