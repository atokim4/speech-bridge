// Vercel AI SDK: generateSpeech with the default openai provider, only OPENAI_BASE_URL set. argv: text out
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(process.env.APP_DIR + "/");
const ai = require("ai");
const { openai } = require("@ai-sdk/openai");
const generate = ai.generateSpeech ?? ai.experimental_generateSpeech;
const { audio, warnings } = await generate({ model: openai.speech("tts-1"), text: process.argv[2] });
writeFileSync(process.argv[3], audio.uint8Array);
if (warnings?.length) console.error(JSON.stringify(warnings));
