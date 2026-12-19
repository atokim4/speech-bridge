import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { decodeWav, encodeWav16, type Pcm } from "../../src/transcribe/pcm.ts";

/** A synthetic "utterance": harmonics of f0 under a 4 Hz syllable envelope. Band energy like voiced speech. */
export interface Utterance {
  start: number;
  end: number;
  f0: number;
  text: string;
}

export function synth(utterances: readonly Utterance[], total: number, rate = 16_000, noiseDb = -60): Pcm {
  const samples = new Float32Array(Math.round(total * rate));
  let seed = 12345;
  const noise = 10 ** (noiseDb / 20);
  for (let i = 0; i < samples.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    samples[i] = ((seed / 0x7fffffff) * 2 - 1) * noise;
  }
  for (const u of utterances) {
    const from = Math.round(u.start * rate);
    const to = Math.round(u.end * rate);
    for (let i = from; i < to; i++) {
      const t = (i - from) / rate;
      const edge = Math.min(1, t / 0.01, (to - i) / rate / 0.01);
      const syllable = 0.55 + 0.45 * Math.abs(Math.sin(Math.PI * 4 * t));
      let v = 0;
      for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * u.f0 * h * t) / h;
      samples[i] = samples[i]! + 0.25 * v * syllable * edge;
    }
  }
  return { samples, sampleRate: rate };
}

/** Dominant f0 of a clip by autocorrelation in 80-400 Hz. */
export function pitchOf(pcm: Pcm): number {
  // use the loudest 0.5 s
  const n = Math.min(pcm.samples.length, pcm.sampleRate / 2);
  let bestStart = 0;
  let bestEnergy = -1;
  for (let s = 0; s + n <= pcm.samples.length; s += Math.round(pcm.sampleRate / 20)) {
    let e = 0;
    for (let i = s; i < s + n; i += 4) e += pcm.samples[i]! ** 2;
    if (e > bestEnergy) {
      bestEnergy = e;
      bestStart = s;
    }
  }
  const x = pcm.samples.subarray(bestStart, bestStart + n);
  let bestLag = 0;
  let best = -Infinity;
  for (let lag = Math.floor(pcm.sampleRate / 400); lag <= Math.ceil(pcm.sampleRate / 80); lag++) {
    let sum = 0;
    for (let i = 0; i + lag < x.length; i++) sum += x[i]! * x[i + lag]!;
    if (sum > best) {
      best = sum;
      bestLag = lag;
    }
  }
  return pcm.sampleRate / bestLag;
}

export interface SeenStt {
  url: string;
  headers: IncomingHttpHeaders;
  fields: Record<string, string[]>;
  file: { name: string; type: string; bytes: Uint8Array } | null;
  json?: unknown;
}

export type SttHandler = (req: SeenStt) => { status?: number; headers?: Record<string, string>; body: unknown } |
  Promise<{ status?: number; headers?: Record<string, string>; body: unknown }>;

/** Stand-in for api.openai.com that parses multipart (binary-safe) and JSON bodies. */
export async function startFakeOpenAI(handler: SttHandler) {
  const seen: SeenStt[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const record: SeenStt = { url: req.url ?? "", headers: req.headers, fields: {}, file: null };
      const type = req.headers["content-type"] ?? "";
      if (type.startsWith("multipart/form-data")) {
        const form = await new Request("http://x/", { method: "POST", body, headers: { "content-type": type } }).formData();
        const entries: Array<[string, FormDataEntryValue]> = [];
        form.forEach((value, key) => entries.push([key, value]));
        for (const [key, value] of entries) {
          if (typeof value === "string") (record.fields[key] ??= []).push(value);
          else record.file = { name: value.name, type: value.type, bytes: new Uint8Array(await value.arrayBuffer()) };
        }
      } else if (body.length) {
        try {
          record.json = JSON.parse(body.toString());
        } catch {
          record.json = body.toString();
        }
      }
      seen.push(record);
      const out = await handler(record);
      res.writeHead(out.status ?? 200, { "content-type": "application/json", ...out.headers });
      res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** gpt-transcribe stub: identifies each uploaded clip by pitch and answers that utterance's text. */
export function pitchTranscriber(utterances: readonly Utterance[], extra: Record<string, unknown> = {}): SttHandler {
  return (req) => {
    if (!req.file) return { status: 400, body: { error: { message: "no file", type: "invalid_request_error", param: "file", code: null } } };
    if (req.fields.response_format?.[0] !== "json") {
      return { status: 400, body: { error: { message: "gpt-transcribe supports response_format json only",
        type: "invalid_request_error", param: "response_format", code: "unsupported_value" } } };
    }
    if (req.fields.timestamp_granularities?.length || req.fields["timestamp_granularities[]"]?.length || req.fields.language) {
      return { status: 400, body: { error: { message: "unsupported parameter", type: "invalid_request_error", param: null, code: null } } };
    }
    const f0 = pitchOf(decodeWav(req.file.bytes));
    const match = utterances.reduce((a, b) => (Math.abs(b.f0 - f0) < Math.abs(a.f0 - f0) ? b : a));
    return { body: { text: match.text, languages: [{ code: "en" }], logprobs: [{ token: "x", logprob: -0.25 }],
      usage: { type: "tokens", input_tokens: 10, output_tokens: 5, total_tokens: 15 }, ...extra } };
  };
}

export function multipart(fields: Record<string, string | string[]>, file?: { bytes: Uint8Array; name: string; type?: string }): FormData {
  const form = new FormData();
  if (file) form.append("file", new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.type ?? "audio/wav" }), file.name);
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) form.append(k, x);
  return form;
}

export const wavOf = (pcm: Pcm) => encodeWav16(pcm);
