// LibreChat: its own TTSService answering an Express request, speech.tts.openai.url moved. argv: text out
// APP_DIR = a LibreChat checkout with packages built; TTS_URL = full address of /audio/speech
const path = require("node:path");
const { writeFileSync } = require("node:fs");
const api = path.join(process.env.APP_DIR, "api");
process.chdir(api);
const req = require("node:module").createRequire(api + "/package.json");
req("module-alias")({ base: api });
const { configSchema } = req("librechat-data-provider");
const { textToSpeech } = req("./server/services/Files/Audio/TTSService");
const express = req("express");
const url = new URL(process.env.TTS_URL);
const parsed = configSchema.strict().safeParse({ version: "1.3.0", speech: { tts: {
  openai: { url: url.href, apiKey: "sk-local", model: "tts-1", voices: ["alloy"] },
  ...(process.env.NO_ALLOW ? {} : { allowedAddresses: [url.host] }) } } });
if (!parsed.success) { console.error(JSON.stringify(parsed.error.issues)); process.exit(2); }
const app = express();
app.use(express.json());
app.post("/tts", (r, s) => { r.config = parsed.data; r.user = { id: "u1" }; return textToSpeech(r, s); });
const server = app.listen(0, "127.0.0.1", async () => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/tts`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ input: process.argv[2], voice: "alloy" }) });
  const body = Buffer.from(await res.arrayBuffer());
  console.log("status", res.status, res.headers.get("content-type"), body.length);
  if (!res.ok) { console.log(body.toString().slice(0, 200)); process.exit(1); }
  writeFileSync(process.argv[3], body);
  process.exit(0);
});
