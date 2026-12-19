import { describe, expect, it } from "vitest";
import { splitText } from "../src/chunk.ts";
import { BridgeError } from "../src/errors.ts";
import { planSpeed } from "../src/speed.ts";
import { DEFAULT_VOICE_MAP, parseVoiceMap, REALTIME_VOICES, resolveVoice } from "../src/voices.ts";

const LEGACY = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"];

describe("voice map", () => {
  it.each(LEGACY)("maps legacy voice %s to a voice Realtime has", (voice) => {
    const resolved = resolveVoice(voice, DEFAULT_VOICE_MAP, "map");
    expect(REALTIME_VOICES).toContain(resolved.label);
    expect(resolved.substituted).toBe(["fable", "nova", "onyx"].includes(voice));
  });

  it("passes marin, cedar and custom voice ids through", () => {
    expect(resolveVoice("marin", DEFAULT_VOICE_MAP, "map")).toEqual({ voice: "marin", label: "marin", substituted: false });
    expect(resolveVoice({ id: "voice_9" }, DEFAULT_VOICE_MAP, "map")).toEqual({ voice: { id: "voice_9" }, label: "voice_9",
      substituted: false });
  });

  it("refuses a speech-only voice under the error policy", () => {
    expect(() => resolveVoice("onyx", DEFAULT_VOICE_MAP, "error")).toThrow(BridgeError);
    try {
      resolveVoice("onyx", DEFAULT_VOICE_MAP, "error");
    } catch (error) {
      expect(error).toMatchObject({ status: 400, param: "voice", code: "voice_not_available" });
    }
  });

  it("parses overrides on top of the defaults", () => {
    expect(parseVoiceMap(" fable=ash , alloy=marin ")).toEqual({ ...DEFAULT_VOICE_MAP, fable: "ash", alloy: "marin" });
    expect(() => parseVoiceMap("fable")).toThrow(/bad pair/);
    expect(() => parseVoiceMap("a=b=c")).toThrow(/bad pair/);
  });
});

describe("sentence chunking", () => {
  it("keeps short text as one piece and collapses whitespace", () => {
    expect(splitText("  Hello\n\nworld.  ", 100)).toEqual(["Hello world."]);
  });

  it("splits at sentence ends and packs sentences up to the limit", () => {
    const text = "One two three. Four five six! Seven eight nine? Ten.";
    const pieces = splitText(text, 30);
    expect(pieces).toEqual(["One two three. Four five six!", "Seven eight nine? Ten."]);
    expect(pieces.join(" ")).toBe(text);
  });

  it("breaks a long sentence at commas before spaces", () => {
    const text = `${"alpha ".repeat(5)}beta, ${"gamma ".repeat(6)}delta.`;
    const pieces = splitText(text, 40);
    for (const piece of pieces) expect([...piece].length).toBeLessThanOrEqual(40);
    expect(pieces[0]!.endsWith("beta,")).toBe(true);
    expect(pieces.join(" ").replace(/\s+/g, " ")).toBe(text);
  });

  it("cuts inside a word only when one word is longer than the limit", () => {
    const word = "x".repeat(50);
    const pieces = splitText(word, 20);
    expect(pieces).toEqual(["x".repeat(20), "x".repeat(20), "x".repeat(10)]);
  });

  it("never loses or reorders words on a 4096-character input", () => {
    const sentences = Array.from({ length: 120 }, (_, i) => `Sentence number ${i} has a few words, and a clause.`);
    const text = sentences.join(" ").slice(0, 4096);
    const pieces = splitText(text, 1200);
    expect(pieces.length).toBeGreaterThan(3);
    for (const piece of pieces) expect([...piece].length).toBeLessThanOrEqual(1200);
    expect(pieces.join(" ")).toBe(text.trim());
  });

  it("handles CJK sentence marks and emoji without splitting surrogate pairs", () => {
    const pieces = splitText("你好。今天很好！😀😀😀", 16);
    expect(pieces.join("")).toBe("你好。今天很好！😀😀😀");
    for (const piece of pieces) expect(piece).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  it("rejects a silly limit", () => {
    expect(() => splitText("x", 3)).toThrow(RangeError);
  });

  it("returns nothing for blank text", () => {
    expect(splitText(" \n ", 100)).toEqual([]);
  });
});

describe("speed plan", () => {
  it("does nothing at 1.0", () => expect(planSpeed(1, "hybrid")).toEqual({ native: undefined, stretch: undefined }));
  it("uses Realtime's own speed inside 0.25..1.5", () => {
    expect(planSpeed(0.25, "hybrid")).toEqual({ native: 0.25, stretch: undefined });
    expect(planSpeed(1.5, "hybrid")).toEqual({ native: 1.5, stretch: undefined });
  });
  it("adds WSOLA for the part above 1.5", () => {
    const plan = planSpeed(3, "hybrid");
    expect(plan.native).toBe(1.5);
    expect(plan.stretch).toBeCloseTo(2);
  });
  it("puts everything on WSOLA in wsola mode", () => expect(planSpeed(2, "wsola")).toEqual({ native: undefined, stretch: 2 }));
  it("400s above 1.5 in native mode", () => {
    expect(() => planSpeed(2, "native")).toThrow(/above 1.5/);
  });
});
