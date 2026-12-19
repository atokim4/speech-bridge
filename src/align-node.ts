import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { logSoftmaxRows, type Emissions, type WordAligner } from "./transcribe/align.ts";

/**
 * Word aligner for Node: int8 ONNX export of facebook/wav2vec2-base-960h (Apache-2.0, English characters) on
 * onnxruntime-node. Neither the runtime nor the model ships with the bridge: onnxruntime-node is an optional
 * dependency, and the model (95 MB) is downloaded on first use into the cache dir and checked against a pinned sha256.
 */
export const DEFAULT_ALIGNER_URL = "https://huggingface.co/onnx-community/wav2vec2-base-960h-ONNX/resolve/" +
  "729c1a6730fb549c20a1c73a3d3f96f11020225e/onnx/model_int8.onnx";
export const DEFAULT_ALIGNER_SHA256 = "2aa77535eea4282df0374ff011c330e7abd84010f5d0cc079e5ed6c8ede2b6c5";
const MODEL_FILE = "wav2vec2-base-960h-int8.onnx";
/** Input samples per output frame (conv feature extractor stride). */
const STRIDE = 320;

export interface NodeAlignerOptions {
  modelDir?: string;
  url?: string;
  sha256?: string;
  threads?: number;
  fetch?: typeof fetch;
  /** Test seam: load onnxruntime from somewhere else. */
  loadRuntime?: () => Promise<OrtModule>;
}

/** The slice of onnxruntime-node we use (typed here so the bridge compiles without the optional package). */
interface OrtTensor {
  data: Float32Array;
  dims: readonly number[];
}
interface OrtSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
}
export interface OrtModule {
  InferenceSession: { create(path: string, options: Record<string, unknown>): Promise<OrtSession> };
  Tensor: new (type: "float32", data: Float32Array, dims: number[]) => OrtTensor;
}

export class AlignerUnavailableError extends Error {}

export function defaultModelDir(env: Record<string, string | undefined> = process.env): string {
  return env.SPEECH_BRIDGE_MODEL_DIR?.trim() || join(env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"), "speech-bridge");
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Downloads the model once (temp file + rename, so a half-written file is never used) and verifies the hash. */
export async function ensureModel(options: Required<Pick<NodeAlignerOptions, "modelDir" | "url" | "sha256">> &
  { fetch: typeof fetch }): Promise<string> {
  const path = join(options.modelDir, MODEL_FILE);
  if (existsSync(path)) {
    if (await sha256File(path) === options.sha256) return path;
    await rm(path, { force: true });
  }
  await mkdir(options.modelDir, { recursive: true });
  const response = await options.fetch(options.url, { redirect: "follow" });
  if (!response.ok) throw new AlignerUnavailableError(`aligner model download failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== options.sha256) throw new AlignerUnavailableError(`aligner model sha256 mismatch (got ${got})`);
  const temp = `${path}.${process.pid}.part`;
  await writeFile(temp, bytes);
  await rename(temp, path);
  return path;
}

/** wav2vec2 feature extractor: zero mean, unit variance over the clip (do_normalize = true). */
function normalize(samples: Float32Array): Float32Array {
  let mean = 0;
  for (const x of samples) mean += x;
  mean /= samples.length || 1;
  let variance = 0;
  for (const x of samples) variance += (x - mean) ** 2;
  const scale = 1 / Math.sqrt(variance / (samples.length || 1) + 1e-7);
  return samples.map((x) => (x - mean) * scale);
}

export function nodeAligner(options: NodeAlignerOptions = {}): WordAligner {
  const modelDir = options.modelDir ?? defaultModelDir();
  const loadRuntime = options.loadRuntime ?? (async () => {
    const specifier = "onnxruntime-node";
    try {
      const mod = (await import(specifier)) as OrtModule & { default?: OrtModule };
      return mod.InferenceSession ? mod : mod.default!;
    } catch (error) {
      throw new AlignerUnavailableError(`onnxruntime-node is not installed (${(error as Error).message.split("\n")[0]})`);
    }
  });
  let session: Promise<{ ort: OrtModule; session: OrtSession }> | null = null;
  const open = () => (session ??= (async () => {
    const ort = await loadRuntime();
    const path = await ensureModel({ modelDir, url: options.url ?? DEFAULT_ALIGNER_URL,
      sha256: options.sha256 ?? DEFAULT_ALIGNER_SHA256, fetch: options.fetch ?? globalThis.fetch });
    const s = await ort.InferenceSession.create(path, {
      intraOpNumThreads: options.threads ?? 2, interOpNumThreads: 1, graphOptimizationLevel: "all",
    });
    return { ort, session: s };
  })().catch((error) => {
    session = null; // a failed download or load is retried on the next request
    throw error;
  }));
  // One inference at a time: wav2vec2 on CPU is the slow part, parallel runs only fight for the same cores.
  let queue: Promise<unknown> = Promise.resolve();

  return {
    name: "wav2vec2-base-960h-int8",
    emissions(samples16k, signal) {
      const run = queue.then(async (): Promise<Emissions> => {
        signal?.throwIfAborted();
        const { ort, session: s } = await open();
        if (samples16k.length < STRIDE * 2) return { logProbs: new Float32Array(0), frames: 0, classes: 32, frameSec: 0.02 };
        const input = new ort.Tensor("float32", normalize(samples16k), [1, samples16k.length]);
        const out = (await s.run({ [s.inputNames[0]!]: input }))[s.outputNames[0]!]!;
        const [, frames, classes] = out.dims as [number, number, number];
        return {
          logProbs: logSoftmaxRows(Float32Array.from(out.data), frames, classes),
          frames, classes, frameSec: STRIDE / 16000,
        };
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}
