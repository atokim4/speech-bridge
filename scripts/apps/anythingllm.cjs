// AnythingLLM: its own getTTSProvider() from server/utils/TextToSpeech, provider "generic-openai". argv: text out
const { writeFileSync } = require("node:fs");
const { getTTSProvider } = require(process.env.APP_DIR + "/server/utils/TextToSpeech");
getTTSProvider().ttsBuffer(process.argv[2]).then((b) => {
  if (!b) process.exit(1);
  writeFileSync(process.argv[3], b);
});
