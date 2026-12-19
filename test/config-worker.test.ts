import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { UpstreamHttpError } from "../src/errors.ts";
import { connectFetch } from "../src/realtime/fetch-socket.ts";

describe("config", () => {
  it("has working defaults", () => {
    const config = loadConfig({});
    expect(config).toMatchObject({ realtimeUrl: "wss://api.openai.com/v1/realtime", upstream: "https://api.openai.com",
      otherPaths: "proxy", route: "realtime", voicePolicy: "map", speedMode: "hybrid", streamDefault: "buffer",
      maxChunkChars: 1200, fidelityMaxWer: 0.34, fidelityRetries: 1 });
    expect(config.modelMap).toEqual({ "tts-1": "gpt-realtime-2.1-mini", "tts-1-hd": "gpt-realtime-2.1-mini",
      "gpt-4o-mini-tts": "gpt-realtime-2.1-mini", "gpt-4o-mini-tts-2025-12-15": "gpt-realtime-2.1-mini" });
  });

  it("reads overrides", () => {
    const config = loadConfig({ SPEECH_BRIDGE_REALTIME_MODEL: "gpt-realtime-2.1", SPEECH_BRIDGE_MODEL_MAP: "tts-1=gpt-x, mine=gpt-y",
      SPEECH_BRIDGE_UPSTREAM: "https://proxy.example.com/", SPEECH_BRIDGE_ACCESS_LOG: "off" });
    expect(config.modelMap["tts-1"]).toBe("gpt-x");
    expect(config.modelMap["tts-1-hd"]).toBe("gpt-realtime-2.1");
    expect(config.modelMap.mine).toBe("gpt-y");
    expect(config.upstream).toBe("https://proxy.example.com");
    expect(config.accessLog).toBe(false);
  });

  it.each([
    [{ SPEECH_BRIDGE_OTHER_PATHS: "maybe" }, /one of proxy, redirect, off/],
    [{ SPEECH_BRIDGE_MAX_CHUNK_CHARS: "5" }, /from 16 to 4096/],
    [{ SPEECH_BRIDGE_REALTIME_URL: "https://api.openai.com/v1/realtime" }, /wss: or ws:/],
    [{ SPEECH_BRIDGE_UPSTREAM: "not a url" }, /not a URL/],
    [{ SPEECH_BRIDGE_MODEL_MAP: "tts-1" }, /bad pair/],
    [{ SPEECH_BRIDGE_TIMEOUT_MS: "abc" }, /must be a number/],
  ])("fails fast on %j", (env, message) => {
    expect(() => loadConfig(env)).toThrow(message);
  });
});

/** A minimal stand-in for the Workers runtime's upgraded WebSocket. */
class FakeWorkerSocket {
  accepted = false;
  sent: string[] = [];
  closed: Array<[number | undefined, string | undefined]> = [];
  private listeners: Record<string, Array<(e: never) => void>> = {};
  accept() {
    this.accepted = true;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closed.push([code, reason]);
  }
  addEventListener(type: string, listener: (e: never) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  emit(type: string, event: unknown) {
    for (const l of this.listeners[type] ?? []) l(event as never);
  }
}

describe("Workers connect (fetch with Upgrade: websocket)", () => {
  it("upgrades over https:// with the caller's headers and wires events", async () => {
    const ws = new FakeWorkerSocket();
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const connect = connectFetch(async (url, init) => {
      calls.push({ url, headers: init.headers });
      return { status: 101, webSocket: ws, headers: new Headers(), text: async () => "" } as never;
    });
    const socket = await connect({ url: "wss://api.openai.com/v1/realtime?model=m", headers: { Authorization: "Bearer k" } });
    expect(calls[0]).toEqual({ url: "https://api.openai.com/v1/realtime?model=m",
      headers: { Authorization: "Bearer k", Upgrade: "websocket" } });
    expect(ws.accepted).toBe(true);
    const messages: string[] = [];
    const closes: number[] = [];
    socket.onMessage((m) => messages.push(m));
    socket.onClose((code) => closes.push(code));
    ws.emit("message", { data: "{\"type\":\"x\"}" });
    ws.emit("message", { data: new TextEncoder().encode("{\"type\":\"y\"}").buffer });
    ws.emit("close", { code: 1000, reason: "" });
    ws.emit("error", {});
    socket.send("hi");
    socket.close();
    expect(messages).toEqual(["{\"type\":\"x\"}", "{\"type\":\"y\"}"]);
    expect(closes).toEqual([1000]); // error after close doesn't fire twice
    expect(ws.sent).toEqual(["hi"]);
    expect(ws.closed).toEqual([[1000, "done"]]);
  });

  it("turns a plain HTTP answer into UpstreamHttpError with status, headers and body", async () => {
    const connect = connectFetch(async () => new Response("{\"error\":{}}", { status: 429, headers: { "retry-after": "9" } }) as never);
    const error = await connect({ url: "wss://x/v1/realtime", headers: {} }).catch((e: unknown) => e) as UpstreamHttpError;
    expect(error).toBeInstanceOf(UpstreamHttpError);
    expect(error.status).toBe(429);
    expect(error.headers["retry-after"]).toBe("9");
    expect(error.bodyText).toBe("{\"error\":{}}");
  });
});
