import { BridgeError, UpstreamHttpError } from "../errors.ts";

export interface ClipResult {
  text: string;
  languages: string[];
  logprobs: number[];
  usage: { input_tokens: number; output_tokens: number; total_tokens: number } | null;
  attempts: number;
}

export interface ClipRequest {
  audio: Uint8Array;
  filename: string;
  contentType: string;
  model: string;
  languages: string[];
  prompt?: string;
  keywords: string[];
  logprobs: boolean;
}

export interface UpstreamOptions {
  fetch: typeof fetch;
  /** e.g. https://api.openai.com */
  base: string;
  headers: Record<string, string>;
  retries: number;
  /** Upper bound for one backoff sleep, whatever retry-after says. */
  maxBackoffMs: number;
  timeoutMs: number;
  signal: AbortSignal;
}

const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function backoffMs(headers: Headers, attempt: number, cap: number): number {
  const ms = Number(headers.get("retry-after-ms"));
  if (Number.isFinite(ms) && ms > 0) return Math.min(ms, cap);
  const seconds = Number(headers.get("retry-after"));
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, cap);
  return Math.min(500 * 2 ** attempt, cap);
}

function headerRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/**
 * POSTs to `${base}${path}` (a fresh body per attempt), retrying network errors, 408/409/429 and 5xx with
 * retry-after. Any other non-2xx answer becomes an UpstreamHttpError that the app returns as is.
 */
export async function postWithRetry(path: string, body: () => BodyInit, o: UpstreamOptions,
  extraHeaders: Record<string, string> = {}): Promise<{ response: Response; attempts: number }> {
  let attempt = 0;
  for (;;) {
    const timeout = AbortSignal.timeout(o.timeoutMs);
    const signal = AbortSignal.any([o.signal, timeout]);
    let response: Response;
    try {
      response = await o.fetch(`${o.base}${path}`, {
        method: "POST", headers: { ...o.headers, ...extraHeaders }, body: body(), signal,
      });
    } catch (error) {
      if (o.signal.aborted) throw error;
      if (attempt >= o.retries) {
        throw new BridgeError(timeout.aborted ? 504 : 502, timeout.aborted
          ? `The upstream call to ${path} timed out after ${o.timeoutMs} ms.`
          : `Could not reach ${o.base}: ${(error as Error).message}`,
        { type: "server_error", code: timeout.aborted ? "upstream_timeout" : "upstream_unreachable" });
      }
      await sleep(Math.min(500 * 2 ** attempt, o.maxBackoffMs), o.signal);
      attempt++;
      continue;
    }
    if (response.ok) return { response, attempts: attempt + 1 };
    const text = await response.text();
    if (RETRYABLE.has(response.status) && attempt < o.retries) {
      await sleep(backoffMs(response.headers, attempt, o.maxBackoffMs), o.signal);
      attempt++;
      continue;
    }
    throw new UpstreamHttpError(response.status, headerRecord(response.headers), text);
  }
}

/** One clip through POST /v1/audio/transcriptions on gpt-transcribe (json only). */
export async function transcribeClip(clip: ClipRequest, o: UpstreamOptions): Promise<ClipResult> {
  const { response, attempts } = await postWithRetry("/v1/audio/transcriptions", () => {
    const form = new FormData();
    form.append("file", new Blob([clip.audio as Uint8Array<ArrayBuffer>], { type: clip.contentType }), clip.filename);
    form.append("model", clip.model);
    form.append("response_format", "json");
    for (const code of clip.languages) form.append("languages[]", code);
    if (clip.prompt) form.append("prompt", clip.prompt);
    for (const k of clip.keywords) form.append("keywords[]", k);
    if (clip.logprobs) form.append("include[]", "logprobs");
    return form;
  }, o);
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body.text !== "string") {
    throw new BridgeError(502, "The upstream transcription answer had no 'text'.",
      { type: "server_error", code: "upstream_bad_response" });
  }
  return {
    text: body.text,
    languages: Array.isArray(body.languages)
      ? body.languages.map((l) => (l as { code?: unknown })?.code).filter((c): c is string => typeof c === "string")
      : [],
    logprobs: Array.isArray(body.logprobs)
      ? body.logprobs.map((l) => (l as { logprob?: unknown })?.logprob).filter((p): p is number => typeof p === "number")
      : [],
    usage: usageOf(body.usage),
    attempts,
  };
}

function usageOf(value: unknown): ClipResult["usage"] {
  const u = value as { type?: string; input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown } | null;
  if (!u || typeof u.input_tokens !== "number") return null;
  const output = typeof u.output_tokens === "number" ? u.output_tokens : 0;
  return { input_tokens: u.input_tokens, output_tokens: output,
    total_tokens: typeof u.total_tokens === "number" ? u.total_tokens : u.input_tokens + output };
}

/** Runs tasks with at most `limit` in flight; the first failure aborts the rest and is rethrown. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, signal: AbortSignal,
  run: (item: T, index: number, signal: AbortSignal) => Promise<R>): Promise<R[]> {
  const abort = new AbortController();
  const onAbort = () => abort.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const index = next++;
      try {
        results[index] = await run(items[index]!, index, abort.signal);
      } catch (error) {
        if (!failure) failure = { error };
        abort.abort(error);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  if (failure) throw (failure as { error: unknown }).error;
  return results;
}
