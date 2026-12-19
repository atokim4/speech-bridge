import { UpstreamHttpError } from "../errors.ts";
import type { Connect, RealtimeSocket } from "./socket.ts";

/** The Workers runtime hands back the client end of an upgraded socket on `response.webSocket`. */
interface UpgradedSocket {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code: number; reason: string }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

type UpgradeFetch = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) =>
  Promise<Response & { webSocket?: UpgradedSocket | null }>;

/**
 * `Connect` for Cloudflare Workers: an outbound WebSocket is a fetch() with `Upgrade: websocket` to the https://
 * form of the URL. `fetchImpl` is injectable for tests.
 */
export function connectFetch(fetchImpl: UpgradeFetch = fetch as unknown as UpgradeFetch): Connect {
  return async ({ url, headers, signal }) => {
    const httpUrl = url.replace(/^ws(s?):\/\//, "http$1://");
    const response = await fetchImpl(httpUrl, { headers: { ...headers, Upgrade: "websocket" }, ...(signal ? { signal } : {}) });
    const ws = response.webSocket;
    if (response.status !== 101 || !ws) {
      const flat: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        flat[name] = value;
      });
      const text = await response.text().catch(() => "");
      throw new UpstreamHttpError(response.status === 101 ? 502 : response.status, flat, text);
    }
    ws.accept();
    let closed = false;
    const closeListeners: Array<(code: number, reason: string) => void> = [];
    const fireClose = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      for (const listener of closeListeners) listener(code, reason);
    };
    ws.addEventListener("close", (event) => fireClose(event.code, event.reason));
    ws.addEventListener("error", () => fireClose(1006, "socket error"));
    const socket: RealtimeSocket = {
      send: (data) => ws.send(data),
      close: () => {
        try {
          ws.close(1000, "done");
        } catch {
          // already closed
        }
      },
      onMessage: (listener) =>
        ws.addEventListener("message", (event) => {
          listener(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer));
        }),
      onClose: (listener) => closeListeners.push(listener),
    };
    return socket;
  };
}
