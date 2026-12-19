import { BridgeError, invalid } from "./errors.ts";

/** The models `/v1/audio/speech` accepted before the 2027-01-06 shutdown (openai SDK `SpeechModel`). */
export const LEGACY_MODELS = ["tts-1", "tts-1-hd", "gpt-4o-mini-tts", "gpt-4o-mini-tts-2025-12-15"] as const;
export const RESPONSE_FORMATS = ["mp3", "opus", "aac", "flac", "wav", "pcm"] as const;
export const STREAM_FORMATS = ["audio", "sse"] as const;
export const MAX_INPUT_CHARS = 4096;
export const MIN_SPEED = 0.25;
export const MAX_SPEED = 4;

export type ResponseFormat = (typeof RESPONSE_FORMATS)[number];
export type StreamFormat = (typeof STREAM_FORMATS)[number];
export type VoiceParam = string | { id: string };

export interface SpeechRequest {
  model: string;
  input: string;
  voice: VoiceParam;
  instructions: string | undefined;
  responseFormat: ResponseFormat;
  speed: number;
  /** `undefined` when the caller didn't send stream_format (the old default was "audio"). */
  streamFormat: StreamFormat | undefined;
}

const KNOWN_FIELDS = new Set(["model", "input", "voice", "instructions", "response_format", "speed", "stream_format"]);

const quoteList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");
const describe = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);

/** Code points, the way the old endpoint counted `input` (an emoji is one character, not two). */
export const charLength = (text: string) => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};

/**
 * Validates a parsed JSON body against the old `/v1/audio/speech` schema and returns OpenAI-shaped 400s
 * (with `param`) for anything the old endpoint would have refused.
 * `allowedModels` is the legacy list plus whatever the operator mapped in config.
 */
export function parseSpeechRequest(body: unknown, allowedModels: ReadonlySet<string>): SpeechRequest {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("The request body must be a JSON object.", null, "invalid_json");
  }
  const raw = body as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(key)) throw invalid(`Unrecognized request argument supplied: ${key}`, key, "unknown_parameter");
  }

  const missing = (param: string) =>
    invalid(`Missing required parameter: '${param}'.`, param, "missing_required_parameter");
  const wrongType = (param: string, expected: string) =>
    invalid(`Invalid type for '${param}': expected ${expected}, but got ${describe(raw[param])} instead.`, param,
      "invalid_type");

  if (raw.model === undefined) throw missing("model");
  if (typeof raw.model !== "string") throw wrongType("model", "a string");
  if (!allowedModels.has(raw.model)) {
    throw invalid(`Invalid value: '${raw.model}'. Supported values are: ${quoteList([...allowedModels])}.`, "model",
      "invalid_value");
  }

  if (raw.input === undefined) throw missing("input");
  if (typeof raw.input !== "string") throw wrongType("input", "a string");
  const length = charLength(raw.input);
  if (length > MAX_INPUT_CHARS) {
    throw invalid(`Invalid 'input': string too long. Expected a string with maximum length ${MAX_INPUT_CHARS}, ` +
      `but got a string with length ${length} instead.`, "input", "string_above_max_length");
  }
  if (raw.input.trim() === "") {
    throw invalid("Invalid 'input': empty string. Expected a string with minimum length 1, but got an empty string " +
      "instead.", "input", "string_below_min_length");
  }

  if (raw.voice === undefined) throw missing("voice");
  let voice: VoiceParam;
  if (typeof raw.voice === "string") {
    if (raw.voice === "") throw invalid("Invalid 'voice': empty string.", "voice", "invalid_value");
    voice = raw.voice;
  } else if (raw.voice !== null && typeof raw.voice === "object" && !Array.isArray(raw.voice)) {
    const id = (raw.voice as Record<string, unknown>).id;
    if (typeof id !== "string" || id === "") {
      throw invalid("Invalid 'voice.id': expected a non-empty string, for example 'voice_1234'.", "voice.id",
        "invalid_type");
    }
    voice = { id };
  } else {
    throw wrongType("voice", "a string or an object with an 'id'");
  }

  let instructions: string | undefined;
  if (raw.instructions !== undefined && raw.instructions !== null) {
    if (typeof raw.instructions !== "string") throw wrongType("instructions", "a string");
    if (charLength(raw.instructions) > MAX_INPUT_CHARS) {
      throw invalid(`Invalid 'instructions': string too long. Expected a string with maximum length ${MAX_INPUT_CHARS}.`,
        "instructions", "string_above_max_length");
    }
    instructions = raw.instructions === "" ? undefined : raw.instructions;
  }

  let responseFormat: ResponseFormat = "mp3";
  if (raw.response_format !== undefined && raw.response_format !== null) {
    if (typeof raw.response_format !== "string") throw wrongType("response_format", "a string");
    if (!(RESPONSE_FORMATS as readonly string[]).includes(raw.response_format)) {
      throw invalid(`Invalid value: '${raw.response_format}'. Supported values are: ${quoteList(RESPONSE_FORMATS)}.`,
        "response_format", "invalid_value");
    }
    responseFormat = raw.response_format as ResponseFormat;
  }

  let speed = 1;
  if (raw.speed !== undefined && raw.speed !== null) {
    if (typeof raw.speed !== "number" || !Number.isFinite(raw.speed)) throw wrongType("speed", "a number");
    if (raw.speed < MIN_SPEED) {
      throw invalid(`Invalid 'speed': decimal below minimum value. Expected a value >= ${MIN_SPEED}, but got ` +
        `${raw.speed} instead.`, "speed", "decimal_below_min_value");
    }
    if (raw.speed > MAX_SPEED) {
      throw invalid(`Invalid 'speed': decimal above maximum value. Expected a value <= ${MAX_SPEED}, but got ` +
        `${raw.speed} instead.`, "speed", "decimal_above_max_value");
    }
    speed = raw.speed;
  }

  let streamFormat: StreamFormat | undefined;
  if (raw.stream_format !== undefined && raw.stream_format !== null) {
    if (typeof raw.stream_format !== "string") throw wrongType("stream_format", "a string");
    if (!(STREAM_FORMATS as readonly string[]).includes(raw.stream_format)) {
      throw invalid(`Invalid value: '${raw.stream_format}'. Supported values are: ${quoteList(STREAM_FORMATS)}.`,
        "stream_format", "invalid_value");
    }
    streamFormat = raw.stream_format as StreamFormat;
  }

  return { model: raw.model, input: raw.input, voice, instructions, responseFormat, speed, streamFormat };
}

/** Parses the raw body text; a body that isn't JSON gets the same 400 the old endpoint gave. */
export function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new BridgeError(400, "We could not parse the JSON body of your request. (HINT: This likely means you " +
      "aren't using your HTTP library correctly. The OpenAI API expects a JSON payload, but what was sent was not " +
      "valid JSON.)", { type: "invalid_request_error", code: "invalid_json" });
  }
}
