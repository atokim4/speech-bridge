/**
 * Local stand-in for OpenAI, used to try real apps against the bridge (scripts/apps/). Nothing here is OpenAI.
 *  - a Realtime socket that "reads" each piece back word for word as a tone whose length depends on the text
 *  - an HTTP upstream for everything else: GET /v1/models answers, POST /v1/audio/speech answers 404
 *    model_not_found, which is what the old endpoint is expected to do after the shutdown
 * Prints one JSON line with both addresses; appends what it was asked to the file named in argv[2].
 */
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { reply, startFakeRealtime, tone } from "../../test/helpers/fake-realtime.ts";

const log = process.argv[2];
const note = (entry: Record<string, unknown>) => {
  if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
};
/** 14 characters a second is ordinary reading pace; never under half a second. */
export const secondsFor = (text: string) => Math.max(0.5, [...text].length / 14);

const realtime = await startFakeRealtime((ws, { text, event }) => {
  const seconds = secondsFor(text);
  note({ kind: "realtime", text, seconds, conversation: (event.response as { conversation?: string }).conversation });
  reply(ws, tone(seconds, 330), text);
});
const http = createServer((req, res) => {
  req.resume();
  note({ kind: "http", method: req.method, path: req.url });
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
    json(200, { object: "list", data: [{ id: "gpt-6-luna", object: "model", created: 0, owned_by: "stand-in" }] });
  } else {
    json(404, { error: { message: "The model does not exist or you do not have access to it.",
      type: "invalid_request_error", param: null, code: "model_not_found" } });
  }
});
await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
process.stdout.write(`${JSON.stringify({ realtime: realtime.url,
  upstream: `http://127.0.0.1:${(http.address() as AddressInfo).port}` })}\n`);
