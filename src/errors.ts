/** OpenAI's error envelope: `{ "error": { message, type, param, code } }`. */
export interface OpenAIErrorBody {
  error: { message: string; type: string; param: string | null; code: string | null };
}

export type ErrorType = "invalid_request_error" | "authentication_error" | "rate_limit_error" | "server_error";

/** An error that already knows its HTTP status and OpenAI-shaped body. */
export class BridgeError extends Error {
  readonly status: number;
  readonly type: ErrorType | string;
  readonly param: string | null;
  readonly code: string | null;
  readonly headers: Record<string, string>;

  constructor(
    status: number,
    message: string,
    options: { type?: ErrorType | string; param?: string | null; code?: string | null; headers?: Record<string, string> } = {},
  ) {
    super(message);
    this.name = "BridgeError";
    this.status = status;
    this.type = options.type ?? (status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error"
      : status >= 500 ? "server_error" : "invalid_request_error");
    this.param = options.param ?? null;
    this.code = options.code ?? null;
    this.headers = options.headers ?? {};
  }

  body(): OpenAIErrorBody {
    return { error: { message: this.message, type: this.type, param: this.param, code: this.code } };
  }
}

export const invalid = (message: string, param: string | null, code: string | null = null) =>
  new BridgeError(400, message, { type: "invalid_request_error", param, code });

/**
 * A non-101 answer to the Realtime WebSocket handshake (bad key, rate limit, no access to the model).
 * The bridge forwards status, body and the rate-limit headers unchanged.
 */
export class UpstreamHttpError extends Error {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly bodyText: string;

  constructor(status: number, headers: Record<string, string>, bodyText: string) {
    super(`Realtime handshake rejected with HTTP ${status}`);
    this.name = "UpstreamHttpError";
    this.status = status;
    this.headers = headers;
    this.bodyText = bodyText;
  }
}

/** Headers worth keeping from an upstream error response. */
export const FORWARDED_ERROR_HEADERS = [
  "retry-after", "retry-after-ms", "x-request-id", "openai-processing-ms",
  "x-ratelimit-limit-requests", "x-ratelimit-remaining-requests", "x-ratelimit-reset-requests",
  "x-ratelimit-limit-tokens", "x-ratelimit-remaining-tokens", "x-ratelimit-reset-tokens",
] as const;

export function errorResponse(error: unknown, extraHeaders: Record<string, string> = {}): Response {
  if (error instanceof UpstreamHttpError) {
    const headers = new Headers(extraHeaders);
    for (const name of FORWARDED_ERROR_HEADERS) {
      const value = error.headers[name];
      if (value !== undefined) headers.set(name, value);
    }
    let body = error.bodyText;
    try {
      const parsed = JSON.parse(body) as Partial<OpenAIErrorBody>;
      if (!parsed || typeof parsed !== "object" || !parsed.error) throw new Error("not an error envelope");
    } catch {
      body = JSON.stringify(new BridgeError(error.status, body.trim() || `Realtime handshake rejected with HTTP ${error.status}`).body());
    }
    headers.set("content-type", "application/json");
    return new Response(body, { status: error.status, headers });
  }
  const bridgeError = error instanceof BridgeError
    ? error
    : new BridgeError(500, "The speech bridge hit an internal error.", { type: "server_error", code: "bridge_internal" });
  const headers = new Headers({ ...extraHeaders, ...bridgeError.headers, "content-type": "application/json" });
  return new Response(JSON.stringify(bridgeError.body()), { status: bridgeError.status, headers });
}
