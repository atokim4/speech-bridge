import { round3, type TimedWord } from "./words.ts";

export interface OutSegment {
  id: number;
  seek: number;
  start: number;
  end: number;
  text: string;
  tokens: number[];
  temperature: number;
  avg_logprob: number | null;
  compression_ratio: number;
  no_speech_prob: number;
}

export interface VerboseTranscription {
  task: "transcribe" | "translate";
  language: string;
  duration: number;
  text: string;
  segments?: OutSegment[];
  words?: TimedWord[];
  usage: { type: "duration"; seconds: number };
}

const pad = (n: number, width: number) => String(n).padStart(width, "0");

/** 3725.5 -> "01:02:05,500" (srt) or "01:02:05.500" (vtt). */
export function clockStamp(seconds: number, separator: "," | "."): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}${separator}${pad(ms % 1000, 3)}`;
}

export interface Cue {
  start: number;
  end: number;
  text: string;
}

export function toSrt(cues: readonly Cue[]): string {
  return cues.map((c, i) => `${i + 1}\n${clockStamp(c.start, ",")} --> ${clockStamp(c.end, ",")}\n${c.text.trim()}\n\n`)
    .join("");
}

export function toVtt(cues: readonly Cue[]): string {
  return `WEBVTT\n\n${cues.map((c) => `${clockStamp(c.start, ".")} --> ${clockStamp(c.end, ".")}\n${c.text.trim()}\n\n`).join("")}`;
}

/** whisper's compression_ratio: UTF-8 length over zlib-compressed length (zlib default level, as Python's). */
export async function compressionRatio(text: string): Promise<number> {
  const bytes = new TextEncoder().encode(text);
  if (!bytes.length) return 0;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  const compressed = await new Response(stream).arrayBuffer();
  return bytes.length / compressed.byteLength;
}

export function joinText(parts: readonly string[]): string {
  return parts.map((p) => p.trim()).filter(Boolean).join(" ");
}

export { round3 };
