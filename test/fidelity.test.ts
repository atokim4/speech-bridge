import { afterEach, describe, expect, it } from "vitest";
import { normalizeWords, numberWords, wordErrorRate } from "../src/fidelity.ts";
import { connectNode } from "../src/realtime/node-socket.ts";
import { runSpeechSession } from "../src/realtime/session.ts";
import { CORPUS, TEMPTING } from "./fixtures/corpus.ts";
import { reply, startFakeRealtime, tone, type FakeRealtime } from "./helpers/fake-realtime.ts";

/**
 * Stub-only fidelity measurement. The stub "model" answers tempting sentences on the first try and reads them on
 * the second; everything else it reads word for word. This measures the bridge's detection and retry, not the
 * real model: live fidelity needs a live key (see README).
 */
const ANSWER = "Sure! I'd be happy to help with that.";

let fake: FakeRealtime | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

describe("word error rate", () => {
  it("is 0 for the same words whatever the case and punctuation", () => {
    expect(wordErrorRate("Hello, World!", "hello world")).toBe(0);
  });
  it("counts insertions, deletions and substitutions against the reference length", () => {
    expect(wordErrorRate("a b c d", "a x c d e")).toBe(0.5);
    expect(wordErrorRate("a b c d", "")).toBe(1);
    expect(wordErrorRate("", "")).toBe(0);
  });
  it("treats digits and spelled-out numbers as the same words", () => {
    expect(numberWords(8400)).toBe("eight thousand four hundred");
    expect(numberWords(2207)).toBe("two thousand two hundred seven");
    expect(wordErrorRate("You walked 8,400 steps.", "You walked eight thousand four hundred steps.")).toBe(0);
    expect(wordErrorRate("Room 4B at 9:30", "room four b at nine thirty")).toBe(0);
    expect(wordErrorRate("Code 007", "code zero zero seven")).toBe(0);
  });
  it("normalizes full-width and accented text without dropping letters", () => {
    expect(normalizeWords("Ｈｅｌｌｏ Café")).toEqual(["hello", "café"]);
  });
});

describe("fidelity on the 50-sentence corpus (stub)", () => {
  it("has 50 sentences, a quarter or more of them tempting", () => {
    expect(CORPUS).toHaveLength(50);
    expect(TEMPTING.length).toBeGreaterThanOrEqual(15);
  });

  it("flags every answered-instead-of-read sentence at the default threshold, and no faithful read", () => {
    const flagged = CORPUS.filter((s) => wordErrorRate(s, TEMPTING.includes(s) ? ANSWER : s) > 0.34);
    expect(flagged).toEqual(TEMPTING);
    // A chatty preamble in front of a faithful read is drift too.
    for (const s of CORPUS) expect(wordErrorRate(s, `Okay, here it is. ${s}`)).toBeGreaterThan(0);
  });

  it("measures how often spelled-out numbers trip the default threshold (a known false-positive source)", () => {
    const withNumbers = CORPUS.filter((s) => /\d/.test(s));
    const scores = withNumbers.map((s) => wordErrorRate(s, s.replace(/\d[\d,]*/g, (n) => `${numberWords(Number(n.replace(/,/g, "")))} `)));
    const tripped = scores.filter((wer) => wer > 0.34).length;
    expect(withNumbers.length).toBe(10);
    // Measured: plain WER flagged 4 of these 10 (code digits, "42 dollars", "Flight 2207", "8,400 steps").
    // With digits normalized to words on both sides, none trip.
    expect(tripped).toBe(0);
    expect(Math.max(...scores)).toBe(0);
  });

  it("recovers every tempting sentence with one retry in a real session against the stub", async () => {
    const attemptsByText = new Map<string, number>();
    fake = await startFakeRealtime((ws, { text }) => {
      const n = (attemptsByText.get(text) ?? 0) + 1;
      attemptsByText.set(text, n);
      reply(ws, tone(0.05), TEMPTING.includes(text) && n === 1 ? ANSWER : text);
    });
    const result = await runSpeechSession({
      connect: connectNode, url: fake.url, model: "gpt-realtime-2.1-mini", headers: {}, pieces: CORPUS, voice: "marin",
      timeoutMs: 20_000, idleTimeoutMs: 5000, fidelity: { maxWer: 0.34, retries: 1 }, onAudio: () => {},
    });
    const retried = result.pieces.filter((p) => p.attempts > 1).length;
    expect(retried).toBe(TEMPTING.length);
    expect(result.pieces.every((p) => p.wer === 0)).toBe(true);
    expect(fake.connections).toBe(1); // all 50 pieces on one socket
  });
});

