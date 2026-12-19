import { BridgeError, invalid } from "../errors.ts";
import { compressionRatio, joinText, round3, toSrt, toVtt, type Cue, type OutSegment, type VerboseTranscription } from "./format.ts";
import { languageName } from "./languages.ts";
import { ANALYSIS_RATE, decodeWav, durationOf, encodeWav16, resample, slice, UnsupportedAudioError, type Pcm } from "./pcm.ts";
import type { TranscriptionRequest } from "./request.ts";
import { mapLimit, transcribeClip, type ClipResult, type UpstreamOptions } from "./upstream.ts";
import { detectSpeech, planSegments, silenceShare, type PlannedSegment, type SegmentPlanOptions } from "./vad.ts";
import { alignWords, type WordAligner } from "./align.ts";
import { estimateWordTimes, type TimedWord } from "./words.ts";

export interface SttSettings {
  /** Upstream model each clip goes to (gpt-transcribe). */
  upstreamModel: string;
  concurrency: number;
  logprobs: boolean;
  /** Padding around each VAD segment in the uploaded clip, so edge phonemes aren't cut. */
  clipPadSec: number;
  plan: SegmentPlanOptions;
}

export interface SttDeps {
  upstream: Omit<UpstreamOptions, "signal">;
  /** Non-WAV containers (ffmpeg on Node). Absent on Workers. */
  decode?: (bytes: Uint8Array, filename: string) => Promise<Pcm>;
  /** Translate segment texts to English, same order and count. */
  translate?: (texts: string[], signal: AbortSignal) => Promise<string[]>;
  /** CTC word aligner (Node + onnxruntime-node, opt-in). Without it, word times are estimated. */
  aligner?: WordAligner;
}

export interface SttResult {
  body: string;
  contentType: string;
  headers: Record<string, string>;
  /** Why word alignment fell back to estimates, for the access log (never sent to the client). */
  alignerError?: string;
}

const JSON_TYPE = "application/json";
const TEXT_TYPE = "text/plain; charset=utf-8";

async function decodeFile(file: File, deps: SttDeps): Promise<Pcm> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    return decodeWav(bytes);
  } catch (error) {
    if (!(error instanceof UnsupportedAudioError)) throw error;
    if (!deps.decode) {
      throw invalid(`This deployment decodes WAV only (${error.message}). Send 16-bit PCM WAV, or run the bridge on ` +
        "Node with ffmpeg (SPEECH_BRIDGE_FFMPEG) to accept mp3, m4a, ogg, webm and the rest.", "file", "unsupported_audio");
    }
    return deps.decode(bytes, file.name || "audio");
  }
}

/** Whole-file path for json/text transcription: one upstream call with the original bytes, nothing decoded. */
async function wholeFile(req: TranscriptionRequest, s: SttSettings, deps: SttDeps, signal: AbortSignal): Promise<ClipResult> {
  const bytes = new Uint8Array(await req.file.arrayBuffer());
  return transcribeClip({
    audio: bytes, filename: req.file.name || "audio.wav", contentType: req.file.type || "application/octet-stream",
    model: s.upstreamModel, languages: req.languages, keywords: req.keywords, logprobs: false,
    ...(req.prompt ? { prompt: req.prompt } : {}),
  }, { ...deps.upstream, signal });
}

interface DoneSegment {
  plan: PlannedSegment;
  window: { from: number; to: number };
  clip: ClipResult;
  text: string;
}

export async function runTranscription(req: TranscriptionRequest, s: SttSettings, deps: SttDeps,
  signal: AbortSignal): Promise<SttResult> {
  const headers: Record<string, string> = { "x-speech-bridge-model": s.upstreamModel };
  const timed = req.responseFormat === "verbose_json" || req.responseFormat === "srt" || req.responseFormat === "vtt";

  if (!timed) {
    const clip = await wholeFile(req, s, deps, signal);
    if (req.task === "translate") {
      if (!deps.translate) throw new BridgeError(500, "No translator configured.", { type: "server_error" });
      clip.text = clip.text.trim() ? (await deps.translate([clip.text.trim()], signal))[0]! : "";
    }
    headers["x-speech-bridge-segments"] = "0";
    if (clip.usage) headers["x-speech-bridge-upstream-tokens"] = String(clip.usage.total_tokens);
    if (req.responseFormat === "text") return { body: `${clip.text.trim()}\n`, contentType: TEXT_TYPE, headers };
    return { body: JSON.stringify({ text: clip.text,
      ...(clip.usage && req.task === "transcribe" ? { usage: { type: "tokens", ...clip.usage } } : {}) }),
      contentType: JSON_TYPE, headers };
  }

  const pcm = resample(await decodeFile(req.file, deps), ANALYSIS_RATE);
  const duration = durationOf(pcm);
  const vad = detectSpeech(pcm);
  const plan = planSegments(vad, s.plan);
  headers["x-speech-bridge-segments"] = String(plan.length);

  // Each clip gets a little audio either side of its segment, never past the middle of the pause to a neighbour.
  const windows = plan.map((seg, i) => ({
    from: Math.max(((plan[i - 1]?.end ?? 0) + seg.start) / 2, seg.start - s.clipPadSec, 0),
    to: Math.min((seg.end + (plan[i + 1]?.start ?? duration)) / 2, seg.end + s.clipPadSec, duration),
  }));
  const clips = await mapLimit(plan, s.concurrency, signal, (_seg, i, sig) => {
    const { from, to } = windows[i]!;
    return transcribeClip({
      audio: encodeWav16(slice(pcm, from, to)), filename: "clip.wav", contentType: "audio/wav",
      model: s.upstreamModel, languages: req.languages, keywords: req.keywords, logprobs: s.logprobs,
      ...(req.prompt ? { prompt: req.prompt } : {}),
    }, { ...deps.upstream, signal: sig });
  });

  let done: DoneSegment[] = plan.map((p, i) => ({ plan: p, window: windows[i]!, clip: clips[i]!, text: clips[i]!.text.trim() }))
    .filter((d) => d.text.length > 0);
  const tokens = clips.reduce((n, c) => n + (c.usage?.total_tokens ?? 0), 0);
  if (tokens) headers["x-speech-bridge-upstream-tokens"] = String(tokens);
  headers["x-speech-bridge-attempts"] = String(clips.reduce((n, c) => n + c.attempts, 0));

  const detected = majority([...req.languages.slice(0, 1), ...clips.flatMap((c) => c.languages.slice(0, 1))]);
  if (req.task === "translate") {
    if (!deps.translate) throw new BridgeError(500, "No translator configured.", { type: "server_error" });
    const translated = done.length ? await deps.translate(done.map((d) => d.text), signal) : [];
    done = done.map((d, i) => ({ ...d, text: translated[i]!.trim() })).filter((d) => d.text.length > 0);
  }

  const cues: Cue[] = done.map((d) => ({ start: d.plan.start, end: d.plan.end, text: d.text }));
  if (req.responseFormat === "srt") return { body: toSrt(cues), contentType: TEXT_TYPE, headers };
  if (req.responseFormat === "vtt") return { body: toVtt(cues), contentType: TEXT_TYPE, headers };

  const out: VerboseTranscription = {
    task: req.task,
    // whisper-1 reports the source language for translations too.
    language: detected ? languageName(detected) : "unknown",
    duration: round3(duration),
    text: joinText(cues.map((c) => c.text)),
    usage: { type: "duration", seconds: Math.ceil(duration) },
  };
  if (req.granularities.has("segment")) {
    out.segments = await Promise.all(done.map(async (d, id): Promise<OutSegment> => ({
      id,
      seek: Math.round(d.plan.start * 100),
      start: round3(d.plan.start),
      end: round3(d.plan.end),
      text: ` ${d.text}`,
      tokens: [],
      temperature: 0,
      avg_logprob: d.clip.logprobs.length && req.task === "transcribe"
        ? round3(d.clip.logprobs.reduce((a, b) => a + b, 0) / d.clip.logprobs.length) : null,
      compression_ratio: round3(await compressionRatio(d.text)),
      no_speech_prob: round3(silenceShare(vad, d.plan.start, d.plan.end)),
    })));
  }
  let alignerError: string | undefined;
  if (req.granularities.has("word")) {
    // The aligner's vocabulary is English letters, and a translation's text doesn't match the audio's words.
    const alignable = deps.aligner && req.task === "transcribe" && (req.languages[0] ?? detected ?? "en").toLowerCase() === "en";
    let aligned = 0;
    const words: TimedWord[] = [];
    for (const d of done) {
      let timed: TimedWord[] | null = null;
      if (alignable && !alignerError) {
        try {
          const em = await deps.aligner!.emissions(slice(pcm, d.window.from, d.window.to).samples, signal);
          timed = alignWords(em, d.text, d.window.from);
        } catch (error) {
          if (signal.aborted) throw error;
          alignerError = (error as Error).message.split("\n")[0]!.slice(0, 300);
        }
      }
      if (timed) aligned++;
      words.push(...(timed ?? estimateWordTimes(d.text, d.plan.regions)));
    }
    out.words = words;
    headers["x-speech-bridge-word-timing"] = aligned === 0 ? "estimated" : aligned === done.length ? "aligned" : "mixed";
    if (aligned) headers["x-speech-bridge-aligner"] = deps.aligner!.name;
  }
  return { body: JSON.stringify(out), contentType: JSON_TYPE, headers, ...(alignerError ? { alignerError } : {}) };
}

function majority(codes: string[]): string | null {
  const counts = new Map<string, number>();
  for (const c of codes) counts.set(c.toLowerCase(), (counts.get(c.toLowerCase()) ?? 0) + 1);
  let best: string | null = null;
  for (const [code, n] of counts) if (!best || n > counts.get(best)!) best = code;
  return best;
}
