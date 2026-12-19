import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

/**
 * A local stand-in for wss://api.openai.com/v1/realtime, shaped from the Realtime guide and the openai SDK's
 * server event types (it started as the speech-over-realtime kit's fake-server.ts). Each response.create is
 * handed to `onResponse`, which decides what the "model" does.
 */
export interface ResponseRequest {
  /** 0-based count of response.create events on this socket. */
  n: number;
  /** The text of the out-of-band input item. */
  text: string;
  event: Record<string, unknown>;
}

export type OnResponse = (socket: WebSocket, request: ResponseRequest, received: unknown[]) => void;

export interface FakeRealtime {
  url: string;
  received: unknown[];
  requests: IncomingMessage[];
  connections: number;
  close(): Promise<void>;
}

export interface FakeOptions {
  /** Answer the handshake with this HTTP status instead of upgrading. */
  reject?: { status: number; body?: string; headers?: Record<string, string> };
}

export async function startFakeRealtime(onResponse: OnResponse, options: FakeOptions = {}): Promise<FakeRealtime> {
  const http = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const state: FakeRealtime = {
    url: "", received: [], requests: [], connections: 0,
    close: () => new Promise((resolve) => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      http.closeAllConnections?.();
      http.close(() => resolve());
    }),
  };
  http.on("upgrade", (req, socket, head) => {
    state.requests.push(req);
    if (options.reject) {
      const { status, body = "", headers = {} } = options.reject;
      const lines = [`HTTP/1.1 ${status} Rejected`, `Content-Length: ${Buffer.byteLength(body)}`, "Connection: close",
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      socket.end(`${lines.join("\r\n")}\r\n\r\n${body}`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.connections++;
      ws.send(JSON.stringify({ type: "session.created", event_id: "evt_0", session: { type: "realtime" } }));
      let n = 0;
      ws.on("message", (data) => {
        const event = JSON.parse(data.toString()) as Record<string, unknown> & { type: string };
        state.received.push(event);
        if (event.type === "session.update") {
          ws.send(JSON.stringify({ type: "session.updated", event_id: "evt_s", session: event.session }));
        }
        if (event.type === "response.create") {
          const response = event.response as { input?: Array<{ content?: Array<{ text?: string }> }> } | undefined;
          const text = response?.input?.[0]?.content?.[0]?.text ?? "";
          onResponse(ws, { n: n++, text, event }, state.received);
        }
      });
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  state.url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/v1/realtime`;
  return state;
}

let counter = 0;
const id = () => `evt_${++counter}`;

/** 24 kHz PCM16 tone, `seconds` long. */
export function tone(seconds: number, hz = 440, amplitude = 8000): Buffer {
  const n = Math.round(24_000 * seconds);
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / 24_000)), i * 2);
  return pcm;
}

export interface ReplyOptions {
  status?: "completed" | "failed" | "incomplete" | "cancelled";
  chunk?: number;
  reason?: string;
  error?: { type: string; code: string; message: string };
  usage?: { input_tokens: number; output_tokens: number; total_tokens: number };
}

/** A whole response: created, audio deltas, transcript, done. */
export function reply(socket: WebSocket, pcm: Buffer, transcript: string, options: ReplyOptions = {}): void {
  const { status = "completed", chunk = 4800 } = options;
  const rid = `resp_${++counter}`;
  const base = { response_id: rid, item_id: `item_${counter}`, output_index: 0, content_index: 0 };
  socket.send(JSON.stringify({ type: "response.created", event_id: id(), response: { id: rid, status: "in_progress" } }));
  for (let i = 0; i < pcm.length; i += chunk) {
    socket.send(JSON.stringify({ type: "response.output_audio.delta", event_id: id(), ...base,
      delta: pcm.subarray(i, i + chunk).toString("base64") }));
  }
  socket.send(JSON.stringify({ type: "response.output_audio_transcript.delta", event_id: id(), ...base, delta: transcript }));
  socket.send(JSON.stringify({ type: "response.output_audio.done", event_id: id(), ...base }));
  const details = status === "completed" ? null
    : { type: status, reason: options.reason ?? "max_output_tokens", ...(options.error ? { error: options.error } : {}) };
  socket.send(JSON.stringify({
    type: "response.done", event_id: id(),
    response: { id: rid, status, status_details: details,
      usage: options.usage ?? { input_tokens: 10, output_tokens: 20, total_tokens: 30 } },
  }));
}

/** Reads the input back word for word: what a perfect read-aloud model would do. */
export const echo = (seconds = 0.5): OnResponse => (ws, { text }) => reply(ws, tone(seconds), text);

export function sendError(socket: WebSocket, error: { type: string; code: string; message: string; param?: string }): void {
  socket.send(JSON.stringify({ type: "error", event_id: id(), error }));
}

export function sendRateLimits(socket: WebSocket, resetSeconds: number): void {
  socket.send(JSON.stringify({ type: "rate_limits.updated", event_id: id(), rate_limits: [
    { name: "requests", limit: 100, remaining: 0, reset_seconds: resetSeconds },
    { name: "tokens", limit: 10000, remaining: 5000, reset_seconds: 99 },
  ] }));
}
