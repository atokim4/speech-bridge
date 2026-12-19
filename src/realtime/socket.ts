/** The few WebSocket operations a speech session needs, so Node (`ws`) and Workers (fetch upgrade) can share it. */
export interface RealtimeSocket {
  send(data: string): void;
  close(): void;
  onMessage(listener: (data: string) => void): void;
  /** Fires once when the socket closes for any reason (clean close, reset, error). */
  onClose(listener: (code: number, reason: string) => void): void;
}

export interface ConnectRequest {
  /** wss:// URL including `?model=`. */
  url: string;
  headers: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * Opens a socket. Rejects with `UpstreamHttpError` when the server answers the handshake with a plain HTTP
 * response (401, 403, 429...), so the bridge can pass it through.
 */
export type Connect = (request: ConnectRequest) => Promise<RealtimeSocket>;
