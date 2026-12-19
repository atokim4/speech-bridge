import { LEGACY_MODELS } from "./schema.ts";
import { parseVoiceMap, type VoicePolicy } from "./voices.ts";

/** The replacement the deprecations page names for tts-1, tts-1-hd and gpt-4o-mini-tts. */
export const DEFAULT_REALTIME_MODEL = "gpt-realtime-2.1-mini";

export interface BridgeConfig {
  realtimeUrl: string;
  /** Legacy model -> Realtime model. */
  modelMap: Record<string, string>;
  /** Where non-speech /v1/* calls go (and speech calls under route "upstream-first"). */
  upstream: string;
  otherPaths: "proxy" | "redirect" | "off";
  /** "upstream-first": try the real /v1/audio/speech and fall back to Realtime once it answers model-gone. */
  route: "realtime" | "upstream-first";
  voiceMap: Record<string, string>;
  voicePolicy: VoicePolicy;
  /** hybrid: Realtime's own speed up to 1.5, WSOLA for the rest; native: Realtime only (>1.5 is a 400); wsola: always WSOLA. */
  speedMode: "hybrid" | "native" | "wsola";
  maxChunkChars: number;
  timeoutMs: number;
  idleTimeoutMs: number;
  /** 0 turns the transcript check off. */
  fidelityMaxWer: number;
  fidelityRetries: number;
  /** What a request without stream_format gets: the whole file at once, or chunks as audio arrives. */
  streamDefault: "buffer" | "stream";
  mp3Bitrate: number;
  opusBitrate: number;
  accessLog: boolean;
}

type Env = Record<string, string | undefined>;

function pick<T extends string>(env: Env, name: string, allowed: readonly T[], fallback: T): T {
  const value = env[name]?.trim();
  if (!value) return fallback;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${name} must be one of ${allowed.join(", ")}, got "${value}"`);
  }
  return value as T;
}

function number(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number from ${min} to ${max}, got "${raw}"`);
  }
  return value;
}

function url(env: Env, name: string, fallback: string, schemes: string[]): string {
  const value = (env[name]?.trim() || fallback).replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL: "${value}"`);
  }
  if (!schemes.includes(parsed.protocol)) throw new Error(`${name} must use ${schemes.join(" or ")}, got "${value}"`);
  return value;
}

/** Reads SPEECH_BRIDGE_* settings; throws a readable error on anything malformed so a bad deploy fails at start. */
export function loadConfig(env: Env): BridgeConfig {
  const realtimeModel = env.SPEECH_BRIDGE_REALTIME_MODEL?.trim() || DEFAULT_REALTIME_MODEL;
  const modelMap: Record<string, string> = Object.fromEntries(LEGACY_MODELS.map((m) => [m, realtimeModel]));
  for (const pair of (env.SPEECH_BRIDGE_MODEL_MAP ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [from, to, extra] = pair.split("=").map((s) => s.trim());
    if (!from || !to || extra !== undefined) throw new Error(`SPEECH_BRIDGE_MODEL_MAP: bad pair "${pair}"`);
    modelMap[from] = to;
  }
  return {
    realtimeUrl: url(env, "SPEECH_BRIDGE_REALTIME_URL", "wss://api.openai.com/v1/realtime", ["wss:", "ws:"]),
    modelMap,
    upstream: url(env, "SPEECH_BRIDGE_UPSTREAM", "https://api.openai.com", ["https:", "http:"]),
    otherPaths: pick(env, "SPEECH_BRIDGE_OTHER_PATHS", ["proxy", "redirect", "off"] as const, "proxy"),
    route: pick(env, "SPEECH_BRIDGE_ROUTE", ["realtime", "upstream-first"] as const, "realtime"),
    voiceMap: parseVoiceMap(env.SPEECH_BRIDGE_VOICE_MAP),
    voicePolicy: pick(env, "SPEECH_BRIDGE_VOICE_POLICY", ["map", "error"] as const, "map"),
    speedMode: pick(env, "SPEECH_BRIDGE_SPEED_MODE", ["hybrid", "native", "wsola"] as const, "hybrid"),
    maxChunkChars: Math.round(number(env, "SPEECH_BRIDGE_MAX_CHUNK_CHARS", 1200, 16, 4096)),
    timeoutMs: number(env, "SPEECH_BRIDGE_TIMEOUT_MS", 120_000, 1, 600_000),
    idleTimeoutMs: number(env, "SPEECH_BRIDGE_IDLE_TIMEOUT_MS", 30_000, 1, 600_000),
    fidelityMaxWer: number(env, "SPEECH_BRIDGE_FIDELITY_MAX_WER", 0.34, 0, 10),
    fidelityRetries: Math.round(number(env, "SPEECH_BRIDGE_FIDELITY_RETRIES", 1, 0, 5)),
    streamDefault: pick(env, "SPEECH_BRIDGE_STREAM_DEFAULT", ["buffer", "stream"] as const, "buffer"),
    mp3Bitrate: Math.round(number(env, "SPEECH_BRIDGE_MP3_KBPS", 64, 8, 160)),
    opusBitrate: Math.round(number(env, "SPEECH_BRIDGE_OPUS_BPS", 32_000, 6_000, 256_000)),
    accessLog: pick(env, "SPEECH_BRIDGE_ACCESS_LOG", ["on", "off"] as const, "on") === "on",
  };
}
