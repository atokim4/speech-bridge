import { invalid } from "./errors.ts";
import type { VoiceParam } from "./schema.ts";

/** Built-in voices the Realtime API accepts (openai SDK `RealtimeAudioConfigOutput["voice"]`). */
export const REALTIME_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"];

/**
 * Speech API voices with no Realtime voice of the same name. OpenAI's TTS guide only says "choose a different
 * voice before migrating", so these defaults are this project's pick (similar register), not OpenAI's.
 * Listen to them and override with SPEECH_BRIDGE_VOICE_MAP.
 */
export const DEFAULT_VOICE_MAP: Readonly<Record<string, string>> = { fable: "verse", nova: "coral", onyx: "cedar" };

export type VoicePolicy = "map" | "error";

export interface ResolvedVoice {
  /** What goes into the Realtime session. */
  voice: VoiceParam;
  /** Header value: the voice actually used, e.g. "cedar" or "voice_1234". */
  label: string;
  /** The caller's voice was replaced. */
  substituted: boolean;
}

/** "fable=ash, nova=marin" -> { fable: "ash", nova: "marin" }; throws on malformed pairs. */
export function parseVoiceMap(spec: string | undefined): Record<string, string> {
  const map: Record<string, string> = { ...DEFAULT_VOICE_MAP };
  if (!spec?.trim()) return map;
  for (const pair of spec.split(",")) {
    const [from, to, extra] = pair.split("=").map((s) => s.trim());
    if (!from || !to || extra !== undefined) throw new Error(`SPEECH_BRIDGE_VOICE_MAP: bad pair "${pair.trim()}"`);
    map[from] = to;
  }
  return map;
}

/**
 * Maps the caller's voice to one Realtime will take. Custom voice ids (`{ id }`) and Realtime voices pass through;
 * mapped legacy voices are swapped (or refused with a 400 under the "error" policy). Unknown names pass through
 * as well, so a voice OpenAI adds later doesn't need a bridge release; Realtime itself rejects bad ones.
 */
export function resolveVoice(voice: VoiceParam, map: Readonly<Record<string, string>>, policy: VoicePolicy): ResolvedVoice {
  if (typeof voice !== "string") return { voice, label: voice.id, substituted: false };
  const target = map[voice];
  if (target === undefined || target === voice) return { voice, label: voice, substituted: false };
  if (policy === "error") {
    throw invalid(`Voice '${voice}' does not exist on the Realtime API. Pick one of ${REALTIME_VOICES.join(", ")} ` +
      "(this bridge runs with SPEECH_BRIDGE_VOICE_POLICY=error, so it won't substitute one for you).", "voice",
      "voice_not_available");
  }
  return { voice: target, label: target, substituted: true };
}
