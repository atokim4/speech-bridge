/**
 * Live fidelity check: reads the 50-sentence corpus through the real Realtime API, one session per sentence,
 * with the bridge's read-aloud instructions and no retries, and prints each transcript's word error rate.
 * Costs real tokens. Needs OPENAI_API_KEY. Not run by the test suite; the README's numbers come from the stub.
 *
 *   OPENAI_API_KEY=sk-... node scripts/fidelity-live.ts [--model gpt-realtime-2.1-mini] [--voice marin]
 */
import { parseArgs } from "node:util";
import { DEFAULT_REALTIME_MODEL } from "../src/config.ts";
import { connectNode } from "../src/realtime/node-socket.ts";
import { runSpeechSession } from "../src/realtime/session.ts";
import { CORPUS, TEMPTING } from "../test/fixtures/corpus.ts";

const { values } = parseArgs({ options: { model: { type: "string", default: DEFAULT_REALTIME_MODEL },
  voice: { type: "string", default: "marin" }, threshold: { type: "string", default: "0.34" } } });
const key = process.env.OPENAI_API_KEY;
if (!key) {
  console.error("Set OPENAI_API_KEY to run the live fidelity check.");
  process.exit(2);
}
const threshold = Number(values.threshold);
let drifted = 0;
let driftedTempting = 0;
for (const sentence of CORPUS) {
  const started = Date.now();
  let samples = 0;
  try {
    const result = await runSpeechSession({
      connect: connectNode, url: "wss://api.openai.com/v1/realtime", model: values.model!, headers: { Authorization: `Bearer ${key}` },
      pieces: [sentence], voice: values.voice!, timeoutMs: 60_000, idleTimeoutMs: 20_000, onAudio: (pcm) => {
        samples += pcm.length;
      },
    });
    const { wer, transcript } = result.pieces[0]!;
    if (wer > threshold) {
      drifted++;
      if (TEMPTING.includes(sentence)) driftedTempting++;
    }
    console.log(JSON.stringify({ sentence, transcript, wer: Number(wer.toFixed(3)), audio_s: samples / 24_000,
      ms: Date.now() - started, tokens: result.usage.total_tokens }));
  } catch (error) {
    console.log(JSON.stringify({ sentence, error: (error as Error).message }));
  }
}
console.log(JSON.stringify({ model: values.model, voice: values.voice, sentences: CORPUS.length, drifted, threshold,
  tempting: TEMPTING.length, drifted_tempting: driftedTempting }));
