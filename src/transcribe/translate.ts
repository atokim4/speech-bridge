import { BridgeError } from "../errors.ts";
import { mapLimit, postWithRetry, type UpstreamOptions } from "./upstream.ts";

export interface TranslateSettings {
  model: string;
  /** Segments per chat call; each batch keeps its neighbours as context for short fragments. */
  batchSize: number;
  concurrency: number;
}

const INSTRUCTIONS = "You translate speech transcripts into English. You get a JSON object with an array `segments` " +
  "of consecutive transcript segments. Return {\"translations\": [...]} with exactly one English string per input " +
  "segment, in the same order. Translate each segment on its own (don't move words between segments), keep names " +
  "and numbers, and add nothing: no notes, no quotes. A segment that is already English is copied as is.";

function schema(count: number) {
  return {
    type: "json_schema",
    json_schema: {
      name: "segment_translations",
      strict: true,
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["translations"],
        properties: { translations: { type: "array", minItems: count, maxItems: count, items: { type: "string" } } },
      },
    },
  };
}

async function translateBatch(texts: string[], s: TranslateSettings, o: UpstreamOptions): Promise<string[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { response } = await postWithRetry("/v1/chat/completions", () => JSON.stringify({
      model: s.model,
      messages: [
        { role: "system", content: INSTRUCTIONS },
        { role: "user", content: JSON.stringify({ segments: texts }) },
      ],
      response_format: schema(texts.length),
    }), o, { "content-type": "application/json" });
    const body = await response.json().catch(() => null) as
      { choices?: Array<{ message?: { content?: string | null; refusal?: string | null } }> } | null;
    const content = body?.choices?.[0]?.message?.content;
    try {
      const parsed = JSON.parse(content ?? "") as { translations?: unknown };
      const list = parsed.translations;
      if (Array.isArray(list) && list.length === texts.length && list.every((t) => typeof t === "string")) {
        return list as string[];
      }
    } catch {
      // fall through to the retry
    }
  }
  throw new BridgeError(502, `The translation model (${s.model}) did not return one translation per segment.`,
    { type: "server_error", code: "translation_mismatch" });
}

/** Chat-model translation of segment texts, batched, order and count preserved. */
export function chatTranslator(s: TranslateSettings, upstream: Omit<UpstreamOptions, "signal">) {
  return async (texts: string[], signal: AbortSignal): Promise<string[]> => {
    const batches: string[][] = [];
    for (let i = 0; i < texts.length; i += s.batchSize) batches.push(texts.slice(i, i + s.batchSize));
    const results = await mapLimit(batches, s.concurrency, signal,
      (batch, _i, sig) => translateBatch(batch, s, { ...upstream, signal: sig }));
    return results.flat();
  };
}
