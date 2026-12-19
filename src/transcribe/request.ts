import { invalid } from "../errors.ts";
import { toLanguageCode } from "./languages.ts";

export const TRANSCRIPTION_FORMATS = ["json", "text", "srt", "verbose_json", "vtt"] as const;
export type TranscriptionFormat = (typeof TRANSCRIPTION_FORMATS)[number];
export type Granularity = "segment" | "word";

/** The whisper-1 era models the bridge answers for; gpt-transcribe is handled too when the caller wants timings. */
export const LEGACY_STT_MODELS = [
  "whisper-1", "gpt-4o-transcribe", "gpt-4o-mini-transcribe", "gpt-4o-mini-transcribe-2025-12-15",
  "gpt-4o-mini-transcribe-2025-03-20",
] as const;

/** OpenAI's documented upload limit. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const AUDIO_EXTENSIONS = ["flac", "mp3", "mp4", "mpeg", "mpga", "m4a", "ogg", "oga", "wav", "webm"];

export interface TranscriptionRequest {
  task: "transcribe" | "translate";
  model: string;
  file: File;
  /** ISO-639-1 hint (from `language`, or the first of `languages[]`). */
  languages: string[];
  prompt?: string;
  keywords: string[];
  responseFormat: TranscriptionFormat;
  granularities: Set<Granularity>;
  /** Accepted for compatibility; gpt-transcribe has no temperature, so it is not forwarded. */
  temperature?: number;
}

function single(form: FormData, name: string): string | undefined {
  const values = form.getAll(name);
  if (values.length > 1) throw invalid(`'${name}' was given more than once.`, name);
  const value = values[0];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw invalid(`'${name}' must be a string, not a file.`, name);
  return value;
}

function list(form: FormData, name: string, splitCommas = true): string[] {
  const values = [...form.getAll(`${name}[]`), ...form.getAll(name)];
  return values.map((v) => {
    if (typeof v !== "string") throw invalid(`'${name}' must be strings, not files.`, name);
    return v;
  }).flatMap((v) => (splitCommas ? v.split(",") : [v])).map((v) => v.trim()).filter(Boolean);
}

/** Validates a whisper-1 style multipart body the way /v1/audio/transcriptions did. */
export function parseTranscriptionForm(form: FormData, task: "transcribe" | "translate"): TranscriptionRequest {
  const file = form.get("file");
  if (file === null) throw invalid("Missing required parameter: 'file'.", "file", "missing_required_parameter");
  if (typeof file === "string") throw invalid("'file' must be an uploaded file, not a string.", "file");
  if (file.size === 0) throw invalid("The audio file is empty.", "file");
  if (file.size > MAX_FILE_BYTES) {
    throw invalid(`Maximum content size limit (${MAX_FILE_BYTES}) exceeded (${file.size} bytes read).`, "file");
  }
  const extension = file.name.includes(".") ? file.name.split(".").pop()!.toLowerCase() : "";
  if (extension && !AUDIO_EXTENSIONS.includes(extension)) {
    throw invalid(`Invalid file format. Supported formats: ${JSON.stringify(AUDIO_EXTENSIONS)}`, "file",
      "invalid_value");
  }

  const model = single(form, "model");
  if (!model?.trim()) throw invalid("Missing required parameter: 'model'.", "model", "missing_required_parameter");

  const format = (single(form, "response_format") ?? "json").trim() as TranscriptionFormat;
  if (!TRANSCRIPTION_FORMATS.includes(format)) {
    throw invalid(`'${format}' is not one of ${JSON.stringify(TRANSCRIPTION_FORMATS)} - 'response_format'`,
      "response_format", "invalid_value");
  }

  const granularityValues = list(form, "timestamp_granularities");
  const granularities = new Set<Granularity>();
  for (const g of granularityValues) {
    if (g !== "segment" && g !== "word") {
      throw invalid(`'${g}' is not one of ['word', 'segment'] - 'timestamp_granularities'`, "timestamp_granularities",
        "invalid_value");
    }
    granularities.add(g);
  }
  if (granularities.size && format !== "verbose_json") {
    throw invalid("response_format must be set verbose_json to use timestamp granularities.", "timestamp_granularities");
  }
  if (!granularities.size) granularities.add("segment");

  const language = single(form, "language");
  const languageList = list(form, "languages");
  if (language !== undefined && languageList.length) {
    throw invalid("Send either 'language' or 'languages', not both.", "language");
  }
  const languages: string[] = [];
  for (const raw of language !== undefined ? [language] : languageList) {
    if (!raw.trim()) continue;
    const code = toLanguageCode(raw);
    if (!code) throw invalid(`Invalid language '${raw}'. Language parameter must be specified in ISO-639-1 format.`, "language");
    if (!languages.includes(code)) languages.push(code);
  }
  const temperatureRaw = single(form, "temperature");
  let temperature: number | undefined;
  if (temperatureRaw !== undefined && temperatureRaw.trim() !== "") {
    temperature = Number(temperatureRaw);
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 1) {
      throw invalid(`${temperatureRaw} is not a valid temperature; it must be between 0 and 1.`, "temperature");
    }
  }

  const keywords = list(form, "keywords", false);
  for (const k of keywords) {
    if (/[<>\r\n]/.test(k)) throw invalid("Keywords can't contain '<', '>', or line breaks.", "keywords");
  }
  const prompt = single(form, "prompt");
  return {
    task, model: model.trim(), file, languages, keywords, responseFormat: format, granularities,
    ...(prompt?.trim() ? { prompt } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
  };
}
