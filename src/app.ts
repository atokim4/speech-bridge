import { Hono, type Context } from "hono";
import { CONTENT_TYPES, createAudioEncoder, formatAvailable, type AudioEncoder, type EncoderPlatform } from "./audio/encoders.ts";
import { Wsola } from "./audio/wsola.ts";
import { splitText } from "./chunk.ts";
import type { BridgeConfig } from "./config.ts";
import { BridgeError, errorResponse, invalid } from "./errors.ts";
import { runSpeechSession, SAMPLE_RATE, type SessionResult } from "./realtime/session.ts";
import type { Connect } from "./realtime/socket.ts";
import { charLength, LEGACY_MODELS, parseJsonBody, parseSpeechRequest, type SpeechRequest } from "./schema.ts";
import { planSpeed } from "./speed.ts";
import { resolveVoice, type ResolvedVoice } from "./voices.ts";

export const VERSION = "0.1.0";
const MAX_BODY_BYTES = 256 * 1024;
/** Headers forwarded to the Realtime handshake; everything else from the caller stays here. */
const FORWARDED_TO_REALTIME = ["authorization", "openai-organization", "openai-project"];
const HOP_BY_HOP = ["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer",
  "host", "content-length"];

export interface Platform {
  connect: Connect;
  encoders: EncoderPlatform;
  fetch: typeof fetch;
  /** One JSON line per request; never includes the input text or the key. */
  log?: (entry: Record<string, unknown>) => void;
}

export function createApp(config: BridgeConfig, platform: Platform): Hono {
  const app = new Hono();
  const allowedModels = new Set<string>([...LEGACY_MODELS, ...Object.keys(config.modelMap)]);

  app.get("/healthz", (c) => c.json({ ok: true, version: VERSION }));

  app.post("/v1/audio/speech", async (c) => {
    const started = Date.now();
    const entry: Record<string, unknown> = { path: "/v1/audio/speech" };
    let response: Response;
    try {
      response = await speech(c, entry);
    } catch (error) {
      response = errorResponse(error);
      if (error instanceof BridgeError) entry.error = error.code;
    }
    if (config.accessLog && platform.log) {
      platform.log({ ...entry, status: response.status, ms: Date.now() - started });
    }
    return response;
  });

  app.all("/v1/*", (c) => other(c));
  app.all("*", () => errorResponse(new BridgeError(404, "Unknown path. This server speaks the OpenAI API under /v1.",
    { type: "invalid_request_error", code: "unknown_url" })));

  async function speech(c: Context, entry: Record<string, unknown>): Promise<Response> {
    const authorization = c.req.header("authorization");
    if (!authorization?.trim()) {
      throw new BridgeError(401, "You didn't provide an API key. You need to provide your API key in an Authorization " +
        "header using Bearer auth (i.e. Authorization: Bearer YOUR_KEY).", { type: "invalid_request_error" });
    }
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > MAX_BODY_BYTES) throw tooLarge();
    const text = await c.req.text();
    if (text.length > MAX_BODY_BYTES) throw tooLarge();
    const request = parseSpeechRequest(parseJsonBody(text), allowedModels);
    Object.assign(entry, {
      model: request.model, format: request.responseFormat, stream: request.streamFormat ?? config.streamDefault,
      chars: charLength(request.input),
    });

    if (config.route === "upstream-first") {
      const upstream = await tryUpstreamSpeech(c, text);
      if (upstream) {
        entry.route = "upstream";
        return upstream;
      }
    }
    entry.route = "realtime";

    if (!formatAvailable(request.responseFormat, platform.encoders)) {
      throw invalid(request.responseFormat === "aac"
        ? "response_format 'aac' is not available on this bridge: no permissively licensed AAC encoder runs as " +
          "wasm. Use 'mp3', 'opus' or 'wav', or build the Docker image with WITH_FFMPEG=1 to get AAC."
        : `response_format '${request.responseFormat}' is not available on this deployment.`,
      "response_format", "unsupported_value");
    }
    const voice = resolveVoice(request.voice, config.voiceMap, config.voicePolicy);
    const speed = planSpeed(request.speed, config.speedMode);
    const pieces = splitText(request.input, config.maxChunkChars);
    const realtimeModel = config.modelMap[request.model] ?? request.model;
    Object.assign(entry, { voice: voice.label, realtime_model: realtimeModel, pieces: pieces.length });

    const headers: Record<string, string> = {};
    for (const name of FORWARDED_TO_REALTIME) {
      const value = c.req.header(name);
      if (value) headers[name === "authorization" ? "Authorization" : name] = value;
    }
    const bridgeHeaders: Record<string, string> = {
      "x-speech-bridge-voice": voice.label,
      "x-speech-bridge-model": realtimeModel,
      "x-speech-bridge-pieces": String(pieces.length),
      ...(voice.substituted ? { "x-speech-bridge-voice-substituted": `${String(request.voice)}->${voice.label}` } : {}),
      ...(speed.stretch ? { "x-speech-bridge-time-stretch": speed.stretch.toFixed(3) } : {}),
    };
    const streamed = request.streamFormat !== undefined || config.streamDefault === "stream";
    const job: Job = { request, voice, pieces, realtimeModel, headers, speed, signal: c.req.raw.signal };
    return streamed
      ? streamSpeech(job, bridgeHeaders, request.streamFormat === "sse", entry)
      : bufferedSpeech(job, bridgeHeaders, entry);
  }

  interface Job {
    request: SpeechRequest;
    voice: ResolvedVoice;
    pieces: string[];
    realtimeModel: string;
    headers: Record<string, string>;
    speed: ReturnType<typeof planSpeed>;
    signal: AbortSignal;
  }

  /** Session -> optional WSOLA -> encoder -> sink. */
  async function pipeline(job: Job, buffered: boolean, sink: (bytes: Uint8Array) => void,
    signal: AbortSignal): Promise<{ result: SessionResult; encoder: AudioEncoder }> {
    const encoder = await createAudioEncoder({
      format: job.request.responseFormat, sampleRate: SAMPLE_RATE, buffered, sink,
      mp3Bitrate: config.mp3Bitrate, opusBitrate: config.opusBitrate,
    }, platform.encoders);
    const stretch = job.speed.stretch ? new Wsola(job.speed.stretch, SAMPLE_RATE) : null;
    try {
      const result = await runSpeechSession({
        connect: platform.connect, url: config.realtimeUrl, model: job.realtimeModel, headers: job.headers,
        pieces: job.pieces, voice: job.voice.voice, style: job.request.instructions, speed: job.speed.native,
        timeoutMs: config.timeoutMs, idleTimeoutMs: config.idleTimeoutMs, signal,
        fidelity: buffered && config.fidelityMaxWer > 0
          ? { maxWer: config.fidelityMaxWer, retries: config.fidelityRetries } : null,
        onAudio: (pcm) => {
          const out = stretch ? stretch.push(pcm) : pcm;
          if (out.length) encoder.write(out);
        },
      });
      if (stretch) {
        const tail = stretch.flush();
        if (tail.length) encoder.write(tail);
      }
      await encoder.end();
      return { result, encoder };
    } catch (error) {
      encoder.abort();
      throw error;
    }
  }

  async function bufferedSpeech(job: Job, bridgeHeaders: Record<string, string>,
    entry: Record<string, unknown>): Promise<Response> {
    const parts: Uint8Array[] = [];
    const { result, encoder } = await pipeline(job, true, (bytes) => parts.push(bytes), job.signal);
    const body = concat(parts);
    const maxWer = Math.max(0, ...result.pieces.map((p) => p.wer));
    const attempts = result.pieces.reduce((n, p) => n + p.attempts, 0);
    Object.assign(entry, { bytes: body.length, wer: Number(maxWer.toFixed(3)), attempts });
    return new Response(body as Uint8Array<ArrayBuffer>, {
      status: 200,
      headers: {
        "content-type": encoder.contentType,
        "content-length": String(body.length),
        ...bridgeHeaders,
        "x-speech-bridge-wer": maxWer.toFixed(3),
        "x-speech-bridge-attempts": String(attempts),
        "x-speech-bridge-tokens": String(result.usage.total_tokens),
      },
    });
  }

  /**
   * Streams encoded audio (or SSE events) as deltas arrive. Holds the HTTP status until the first audio byte, so a
   * bad key, a rate limit or a refused request still gets its proper status code instead of a broken 200.
   */
  function streamSpeech(job: Job, bridgeHeaders: Record<string, string>, sse: boolean,
    entry: Record<string, unknown>): Promise<Response> {
    const abort = new AbortController();
    job.signal.addEventListener("abort", () => abort.abort(), { once: true });
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let bytes = 0;
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
      cancel: () => {
        closed = true;
        abort.abort();
      },
    });
    const send = (chunk: Uint8Array) => {
      if (closed) return;
      bytes += chunk.length;
      if (sse) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "speech.audio.delta", audio: toBase64(chunk) })}\n\n`));
      } else controller.enqueue(chunk);
    };

    return new Promise<Response>((resolve) => {
      let headersSent = false;
      const respond = () => {
        if (headersSent) return;
        headersSent = true;
        resolve(new Response(stream, {
          status: 200,
          headers: {
            "content-type": sse ? "text/event-stream" : CONTENT_TYPES[job.request.responseFormat],
            "cache-control": "no-cache",
            ...bridgeHeaders,
          },
        }));
      };
      pipeline(job, false, (chunk) => {
        send(chunk);
        respond();
      }, abort.signal).then(({ result }) => {
        entry.bytes = bytes;
        if (sse && !closed) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "speech.audio.done", usage: result.usage })}\n\n`));
        }
        respond();
        if (!closed) {
          closed = true;
          controller.close();
        }
      }, (error: unknown) => {
        entry.bytes = bytes;
        if (error instanceof BridgeError) entry.error = error.code;
        if (!headersSent) {
          headersSent = true;
          closed = true;
          resolve(errorResponse(error));
          return;
        }
        if (closed) return;
        closed = true;
        if (sse) {
          const body = error instanceof BridgeError ? error.body().error
            : { message: "The speech bridge hit an internal error.", type: "server_error", param: null, code: null };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "error", error: body })}\n\n`));
          controller.close();
        } else controller.error(error); // the client sees a cut-off body, as with any dropped stream
      });
    });
  }

  /** Under route "upstream-first": the real endpoint's answer, or null when it says the model is gone. */
  async function tryUpstreamSpeech(c: Context, body: string): Promise<Response | null> {
    const response = await platform.fetch(`${config.upstream}/v1/audio/speech`, {
      method: "POST", headers: forwardHeaders(c.req.raw.headers), body, signal: c.req.raw.signal,
    });
    if (response.ok) return passthrough(response);
    if ([400, 404, 410].includes(response.status)) {
      const text = await response.text();
      const gone = response.status === 410 || (() => {
        try {
          const error = (JSON.parse(text) as { error?: { code?: string; param?: string } }).error;
          return error?.code === "model_not_found" || error?.code === "model_deprecated" ||
            (response.status === 400 && error?.param === "model");
        } catch {
          return response.status === 404;
        }
      })();
      if (gone) return null;
      return new Response(text, { status: response.status, headers: cleanResponseHeaders(response.headers) });
    }
    return passthrough(response);
  }

  async function other(c: Context): Promise<Response> {
    const url = new URL(c.req.url);
    const target = `${config.upstream}${url.pathname}${url.search}`;
    if (config.otherPaths === "off") {
      return errorResponse(new BridgeError(404, `This bridge only serves POST /v1/audio/speech; ${c.req.method} ` +
        `${url.pathname} is not proxied (SPEECH_BRIDGE_OTHER_PATHS=off).`, { code: "unknown_url" }));
    }
    if (config.otherPaths === "redirect") return new Response(null, { status: 307, headers: { location: target } });
    const method = c.req.method;
    const hasBody = method !== "GET" && method !== "HEAD";
    const init: RequestInit & { duplex?: "half" } = {
      method, headers: forwardHeaders(c.req.raw.headers), redirect: "manual", signal: c.req.raw.signal,
      ...(hasBody ? { body: c.req.raw.body, duplex: "half" } : {}),
    };
    try {
      return passthrough(await platform.fetch(target, init));
    } catch (error) {
      if (c.req.raw.signal.aborted) throw error;
      return errorResponse(new BridgeError(502, `Could not reach ${config.upstream}: ${(error as Error).message}`,
        { type: "server_error", code: "upstream_unreachable" }));
    }
  }

  return app;
}

function forwardHeaders(incoming: Headers): Headers {
  const headers = new Headers(incoming);
  for (const name of HOP_BY_HOP) headers.delete(name);
  headers.delete("accept-encoding"); // let fetch negotiate; we pass bodies through as they come
  return headers;
}

function cleanResponseHeaders(incoming: Headers): Headers {
  const headers = new Headers(incoming);
  for (const name of HOP_BY_HOP) headers.delete(name);
  headers.delete("content-encoding"); // fetch already decoded the body
  return headers;
}

const passthrough = (response: Response) =>
  new Response(response.body, { status: response.status, statusText: response.statusText,
    headers: cleanResponseHeaders(response.headers) });

const tooLarge = () => new BridgeError(413, `Request body is larger than ${MAX_BODY_BYTES} bytes.`,
  { type: "invalid_request_error", code: "request_too_large" });

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
