import { invalid } from "./errors.ts";

/** Realtime's `audio.output.speed` range. */
export const REALTIME_MAX_SPEED = 1.5;
export const REALTIME_MIN_SPEED = 0.25;

export interface SpeedPlan {
  /** Sent as session audio.output.speed (undefined = leave Realtime at 1.0). */
  native: number | undefined;
  /** WSOLA tempo factor applied to the PCM afterwards (undefined = none). */
  stretch: number | undefined;
}

/** Splits the Speech API's 0.25..4 speed between Realtime's own 0.25..1.5 and a WSOLA stretch. */
export function planSpeed(speed: number, mode: "hybrid" | "native" | "wsola"): SpeedPlan {
  if (speed === 1) return { native: undefined, stretch: undefined };
  if (mode === "wsola") return { native: undefined, stretch: speed };
  if (speed <= REALTIME_MAX_SPEED) return { native: speed, stretch: undefined };
  if (mode === "native") {
    throw invalid(`Invalid 'speed': ${speed} is above ${REALTIME_MAX_SPEED}, the most the Realtime API allows, and ` +
      "this bridge runs with SPEECH_BRIDGE_SPEED_MODE=native.", "speed", "unsupported_value");
  }
  return { native: REALTIME_MAX_SPEED, stretch: speed / REALTIME_MAX_SPEED };
}
