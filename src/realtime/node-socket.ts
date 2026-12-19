import WebSocket from "ws";
import { UpstreamHttpError } from "../errors.ts";
import type { Connect, RealtimeSocket } from "./socket.ts";

const HANDSHAKE_BODY_LIMIT = 64 * 1024;

/** `Connect` over the `ws` package (Node, Docker image). */
export const connectNode: Connect = ({ url, headers, signal }) =>
  new Promise<RealtimeSocket>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const ws = new WebSocket(url, { headers, handshakeTimeout: 15_000, perMessageDeflate: false });
    let opened = false;
    const onAbort = () => ws.terminate();
    signal?.addEventListener("abort", onAbort, { once: true });

    ws.on("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= HANDSHAKE_BODY_LIMIT) chunks.push(chunk);
      });
      res.on("end", () => {
        const flat: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) flat[name] = Array.isArray(value) ? value.join(", ") : value;
        }
        signal?.removeEventListener("abort", onAbort);
        reject(new UpstreamHttpError(res.statusCode ?? 502, flat, Buffer.concat(chunks).toString("utf8")));
        ws.terminate();
      });
      res.on("error", (error) => reject(error));
    });
    ws.on("error", (error) => {
      if (!opened) {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      }
    });
    ws.on("open", () => {
      opened = true;
      signal?.removeEventListener("abort", onAbort);
      let closed = false;
      const closeListeners: Array<(code: number, reason: string) => void> = [];
      const fireClose = (code: number, reason: string) => {
        if (closed) return;
        closed = true;
        for (const listener of closeListeners) listener(code, reason);
      };
      ws.on("close", (code, reason) => fireClose(code, reason.toString("utf8")));
      ws.on("error", (error) => fireClose(1006, error.message));
      resolve({
        send: (data) => ws.send(data),
        close: () => {
          if (ws.readyState === WebSocket.OPEN) ws.close(1000);
          else ws.terminate();
        },
        onMessage: (listener) => ws.on("message", (data) => listener(data.toString())),
        onClose: (listener) => closeListeners.push(listener),
      });
    });
  });
