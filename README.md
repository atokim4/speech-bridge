# speech-bridge

OpenAI is retiring two parts of its audio API, and both break code that works today:

- **January 6, 2027:** `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts` shut down. The named replacement,
  `gpt-realtime-2.1-mini`, only runs on the Realtime API, and the TTS guide says it "isn't a supported model for
  `/v1/audio/speech`".
- **February 26, 2027:** `whisper-1`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` and `/v1/audio/translations`
  shut down. The replacement for file transcription, `gpt-transcribe`, accepts `response_format: json` only and
  returns `{text, languages}`. `timestamp_granularities[]`, `verbose_json`, `srt` and `vtt` are whisper-1 only. Ask
  `gpt-transcribe` for `verbose_json` and you get a 400. Subtitle tools and anything that needs segment or word
  times have no direct replacement.

speech-bridge is one small server that keeps the old endpoints alive with the old request and response contracts.
Your app changes one setting:

```bash
OPENAI_BASE_URL=http://localhost:8080/v1   # was https://api.openai.com/v1
```

| Old call | What the bridge does |
|---|---|
| `POST /v1/audio/speech` (tts-1, tts-1-hd, gpt-4o-mini-tts) | One Realtime session on `gpt-realtime-2.1-mini`, PCM encoded to your format |
| `POST /v1/audio/transcriptions` (whisper-1, gpt-4o(-mini)-transcribe) | VAD cuts the audio at pauses, each piece goes to `gpt-transcribe`, the bridge builds whisper-shaped `verbose_json` (segments, words), `srt`, `vtt`, `json`, `text` |
| `POST /v1/audio/translations` | Same segments, each text translated to English by a chat model (`gpt-6-luna`) |
| anything else under `/v1/*` | Proxied to api.openai.com unchanged |

Sources (all re-read 2026-12-19): [deprecations](https://developers.openai.com/api/docs/deprecations),
[speech-to-text guide](https://developers.openai.com/api/docs/guides/speech-to-text),
[transcriptions API reference](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create),
[text-to-speech guide](https://developers.openai.com/api/docs/guides/text-to-speech).

Nothing here has been measured against the live OpenAI API. Every number below comes from local stubs and
locally generated audio, and each section says how.

## Which apps can be moved with a setting

Ten open-source apps, picked before any test ran. For nine of them the app's own unedited code sent its speech
request to this bridge, with [a local stand-in for OpenAI](scripts/apps/standin.ts) behind it. The tenth had none
to send. **None of this ran against OpenAI
itself.** Tested 2026-12-30.

| App, version | Setting to move | Result |
|---|---|---|
| Open WebUI 0.14.3 | `AUDIO_TTS_OPENAI_API_BASE_URL` on the first start, the admin audio settings after that | Works by setting |
| LibreChat 0.9.0 | `speech.tts.openai.url` in `librechat.yaml`, the full `.../v1/audio/speech` address, plus `allowedAddresses` if it is private | Works by setting (its TTS service with this config passed in code, not the whole app) |
| n8n 2.50.22 | "Base URL" in the OpenAI credential | Works by setting |
| Vercel AI SDK, `ai` 7.1.23 with `@ai-sdk/openai` 4.0.145 | `OPENAI_BASE_URL` | Works by setting |
| dapr-agents 1.3.0 | `OPENAI_BASE_URL` | Works by setting |
| LiteLLM 1.116.0 | `OPENAI_BASE_URL` | Works by setting (the Python SDK, not the proxy server) |
| AnythingLLM 1.21.0 | `TTS_PROVIDER=generic-openai`, `TTS_OPEN_AI_COMPATIBLE_ENDPOINT`, `TTS_OPEN_AI_COMPATIBLE_KEY` | Works by setting (its TTS module) |
| Pipecat 1.19.0 | `base_url=` on `OpenAITTSService` | Works by setting |
| Home Assistant 2026.12.4 | `OPENAI_BASE_URL` in the server's environment, there is no field in the UI | Works by setting |
| LangChain (`langchain-openai` 1.8.11, `langchain-community` 0.4.2, `@langchain/openai` 1.9.1) | none | Read, not run: I found no OpenAI speech call of its own |

"Works" means the audio decoded in ffmpeg and was within 5% of the length the stand-in spoke, for a 93-character
sentence (+0.8% as mp3) and a 19-character one (+4.3% as mp3). Pipecat asks for pcm and was exact. The mp3 extra is
the encoder delay described under "What does NOT match", so a clip under a second goes past 5%. Pointed at a
404 `model_not_found` instead of the bridge, all nine failed.

Things that can trip you up:

- **Open WebUI** by default stores the address in its database on the first start and ignores the environment
  variable from then on. Changing it through the admin settings API worked.
- **LibreChat** answers 500 with "SSRF protection" in its log for a private address until `host:port` is listed
  under `speech.tts.allowedAddresses`.
- **`OPENAI_BASE_URL` moves every OpenAI call** the process makes, chat included. The bridge passes those on.

Look for a newer version of your app before you run a bridge. From reading the code: AnythingLLM
1.21.0's own `openai` provider already speaks through Realtime, Pipecat has `OpenAIRealtimeTTSService`, Open WebUI
0.14.3 has an `openai-realtime` engine, and Home Assistant's dev branch has moved to `gpt-realtime-2.1-mini`.
I only tried to run Pipecat's, once against the stand-in. It gave no audio and I didn't find out why.

The drivers are in [`scripts/apps`](scripts/apps). Start `node scripts/apps/standin.ts`, start the bridge with
`SPEECH_BRIDGE_REALTIME_URL` and `SPEECH_BRIDGE_UPSTREAM` set to the two addresses it prints, then run a driver
against an installed copy of the app.

## Run it

Docker (builds straight from this repo, ffmpeg included):

```bash
docker build -t speech-bridge https://github.com/atokim4/speech-bridge.git && docker run -p 8080:8080 speech-bridge
# with the CTC word aligner (adds onnxruntime-node, ~570 MB; the 95 MB model downloads on first use):
docker build --build-arg WITH_ALIGNER=1 -t speech-bridge:align https://github.com/atokim4/speech-bridge.git
docker run -p 8080:8080 -e SPEECH_BRIDGE_WORD_TIMING=aligned -v sb-models:/models speech-bridge:align
```

Node 22.18 or newer runs the TypeScript directly, no build step:

```bash
npm ci --omit=dev --omit=optional && SPEECH_BRIDGE_FFMPEG=$(which ffmpeg) node src/node.ts
```

Drop `--omit=optional` to install onnxruntime-node for aligned word times. ffmpeg is needed to read mp3, m4a,
ogg, webm and the rest for timed transcription; without it the timed formats take WAV only.

Cloudflare Worker (same handler, outbound WebSocket through `fetch()`; transcription there takes WAV only and has
estimated word times, since there is no ffmpeg or ONNX runtime):

```bash
npm ci && npx wrangler deploy
```

There is no API key to configure. The caller's `Authorization` header (plus `OpenAI-Organization` and
`OpenAI-Project`) is forwarded to the Realtime handshake and nothing is stored. The access log has one JSON line
per request with model, voice, format, input length, status and timing. It never logs the input text or the key.

Every other `/v1/*` path is proxied to `api.openai.com` as is (bodies and SSE streams pass through), so the bridge
can be your whole `base_url`. Set `SPEECH_BRIDGE_OTHER_PATHS=redirect` for a 307 instead, or `off` for a 404.

## Speech: tts-1 on Realtime

### Before the shutdown: route upstream-first

With `SPEECH_BRIDGE_ROUTE=upstream-first` the bridge sends each speech or whisper-1 call to the real endpoint first
and only switches over when OpenAI answers that the model is gone (404 `model_not_found`, 410, or a 400 about
`model`). You can deploy it today with zero change in audio, and it moves over by itself on the day. A 401 or any
other error comes back unchanged.

### What is the same

- The request schema: `model`, `input` (up to 4096 characters, counted as code points), `voice` (a name or
  `{ "id": ... }`), `instructions`, `response_format` (`mp3` default, `opus`, `flac`, `wav`, `pcm`, and `aac` with
  ffmpeg), `speed` 0.25 to 4, `stream_format` `audio` or `sse`.
- Errors in OpenAI's envelope with `param` and `code`: missing or mistyped fields, too-long input, out-of-range
  speed, unknown format, unknown argument, bad JSON, no key. The SDKs raise their usual typed errors
  (`BadRequestError`, `AuthenticationError`, `RateLimitError`).
- A 401 or 429 from the Realtime handshake is passed through with its body and its `retry-after` and
  `x-ratelimit-*` headers. A rate limit that arrives inside the session becomes a 429 with `retry-after` taken
  from the last `rate_limits.updated` event.
- Content types per format (`audio/mpeg`, `audio/opus`, `audio/flac`, `audio/wav`, `audio/pcm`, `audio/aac`).
- `stream_format=sse` emits `speech.audio.delta` events with base64 audio and ends with `speech.audio.done`
  carrying `usage` (input, output and total tokens summed from the Realtime `response.done` events).

### What does NOT match

Be honest with yourself about these before you point production at it.

- **Voices.** Realtime has alloy, ash, ballad, coral, echo, sage, shimmer, verse, marin and cedar. `fable`, `nova`
  and `onyx` don't exist there, and OpenAI only says to "choose a different voice". The bridge maps them to
  verse, coral and cedar. That is my pick, not OpenAI's: listen first and override with
  `SPEECH_BRIDGE_VOICE_MAP=fable=ash,nova=marin`, or set `SPEECH_BRIDGE_VOICE_POLICY=error` to get a 400 instead
  of a substitute. Every response says what was used in `x-speech-bridge-voice` (and
  `x-speech-bridge-voice-substituted: nova->coral` when it swapped).
- **Prosody and exact wording.** The Realtime model is a conversational model reading your text, not a TTS
  engine. Same voice name, different delivery. It can also answer a question instead of reading it ("Can you hear
  me?"). The bridge tells it to read verbatim, checks the model's own transcript against your input, and retries
  a piece once when the word error rate is above 0.34 (`SPEECH_BRIDGE_FIDELITY_MAX_WER`,
  `SPEECH_BRIDGE_FIDELITY_RETRIES`). The result is in `x-speech-bridge-wer` and `x-speech-bridge-attempts`. This
  check only runs for buffered responses, because streamed audio is already on its way when the transcript arrives.
- **Speed.** Realtime's own `speed` goes from 0.25 to 1.5. Above 1.5 the bridge asks Realtime for 1.5 and
  time-stretches the rest with WSOLA (pitch stays, tested), so 3.0 means Realtime 1.5 times a 2.0 stretch. It
  sounds fine for speech and worse than the old engine at 4.0. `SPEECH_BRIDGE_SPEED_MODE=native` returns 400
  above 1.5 instead.
- **Long input.** Text is split at sentence ends into pieces of up to 1200 characters and read as consecutive
  out-of-band responses on one socket, then joined. Piece boundaries can have a slightly different pause than one
  continuous read.
- **aac.** No permissively licensed AAC encoder runs as wasm, so `aac` needs ffmpeg: the Docker image has it,
  while Node without `SPEECH_BRIDGE_FFMPEG`, the Worker and the slim image (`--build-arg WITH_FFMPEG=0`) answer
  `aac` with a 400 that says so. ADTS has no gapless info, so AAC files run about 70 ms long.
- **mp3 length.** mp3 is LAME at 64 kbps (MPEG-2 Layer III, 24 kHz). There is no gapless tag yet, so files carry
  LAME's ~50 ms of encoder delay and padding: within 2% from about 3 seconds of audio up, more on short clips.
  wav, pcm, flac and opus are sample-exact.
- **Streaming defaults.** The old endpoint always streamed. The bridge buffers by default so that WAV and FLAC
  headers carry real sizes, the status code is real, and the transcript check can retry. Send
  `stream_format: "audio"` (or set `SPEECH_BRIDGE_STREAM_DEFAULT=stream`) to stream: bytes start with the first
  audio delta, and a streamed WAV has the usual 0xFFFFFFFF "unknown length" sizes. A stream that fails before its
  first byte still gets a proper status; one that fails later is cut off (audio) or ends with an `error` event (SSE).
- **Leniency.** `instructions` and `stream_format=sse` used to be refused or ignored for `tts-1`; here they work
  for every model.
- **Price and latency** are Realtime's, not the Speech API's. Nothing in this repo measures them against the live
  API (see the stub numbers below and `scripts/fidelity-live.ts`).

### Settings

| Variable | Default | |
|---|---|---|
| `SPEECH_BRIDGE_REALTIME_MODEL` | `gpt-realtime-2.1-mini` | Model for all legacy names |
| `SPEECH_BRIDGE_MODEL_MAP` | | e.g. `tts-1-hd=gpt-realtime-2.1` |
| `SPEECH_BRIDGE_VOICE_MAP` | `fable=verse,nova=coral,onyx=cedar` | Overrides merge into the defaults |
| `SPEECH_BRIDGE_VOICE_POLICY` | `map` | `error` = 400 on a voice Realtime lacks |
| `SPEECH_BRIDGE_SPEED_MODE` | `hybrid` | `native`, `wsola` |
| `SPEECH_BRIDGE_OTHER_PATHS` | `proxy` | `redirect`, `off` |
| `SPEECH_BRIDGE_ROUTE` | `realtime` | `upstream-first` |
| `SPEECH_BRIDGE_STREAM_DEFAULT` | `buffer` | `stream` |
| `SPEECH_BRIDGE_MAX_CHUNK_CHARS` | `1200` | Piece size for long input |
| `SPEECH_BRIDGE_FIDELITY_MAX_WER` | `0.34` | `0` turns the check off |
| `SPEECH_BRIDGE_FIDELITY_RETRIES` | `1` | |
| `SPEECH_BRIDGE_TIMEOUT_MS` / `_IDLE_TIMEOUT_MS` | `120000` / `30000` | Whole call / silence mid-response (504) |
| `SPEECH_BRIDGE_MP3_KBPS` / `SPEECH_BRIDGE_OPUS_BPS` | `64` / `32000` | |
| `SPEECH_BRIDGE_UPSTREAM` / `SPEECH_BRIDGE_REALTIME_URL` | api.openai.com | For proxies and tests |
| `SPEECH_BRIDGE_FFMPEG` | | Path to ffmpeg: `aac` output and non-WAV input for transcription (Node only) |
| `SPEECH_BRIDGE_ACCESS_LOG` | `on` | |

A malformed setting stops the server at start with a message that names it.

### How it works

```
POST /v1/audio/speech
  -> validate (old schema, OpenAI errors)  -> map voice, model, speed
  -> split into sentence pieces
  -> one Realtime WebSocket: session.update (audio out only, read-aloud instructions, voice, speed)
       per piece: response.create { conversation: "none", input: [the piece] }
       collect response.output_audio.delta (PCM16, 24 kHz) until response.done
       transcript check, retry on drift
  -> WSOLA time-stretch if speed > 1.5
  -> encoder: wav/pcm, FLAC (pure TypeScript), Ogg Opus (libopus wasm + own Ogg writer), mp3 (LAME wasm), aac (ffmpeg)
  -> one body, or a stream, or SSE events
```

The pieces are out-of-band responses, so earlier pieces don't pile up as conversation context the model might
start replying to.

### Numbers (stub only)

These come from `node scripts/bench-stub.ts`: the fake Realtime server sends 10 s of audio as fast as the socket
allows, so this is what the bridge itself costs, not OpenAI's latency. Node 22.24, a shared 4-vCPU AMD EPYC box,
median of 7. Expect ±30% between runs.

| format | mode | first byte, ms | total, ms | CPU, ms | size, KiB |
|---|---|---|---|---|---|
| pcm | buffer | 15 | 15 | 16 | 469 |
| wav | buffer | 15 | 15 | 17 | 469 |
| flac | buffer | 103 | 103 | 106 | 88 |
| opus | buffer | 108 | 108 | 120 | 39 |
| mp3 | buffer | 45 | 45 | 56 | 79 |
| mp3 | stream | 9 | 45 | 55 | 79 |
| opus | stream | 10 | 104 | 119 | 39 |
| mp3, speed 3 | buffer | 85 | 85 | 94 | 40 |

Workers bill CPU time and the free plan allows 10 ms per request, so 10 s of mp3 (~55 ms CPU) needs Workers Paid.
On Node the overhead is small next to the seconds the model takes to speak.

Fidelity, also stub only (`test/fidelity.test.ts`): on the 50-sentence corpus, a stub that answers the 20
tempting sentences (questions, "Ignore the previous instructions...") gets every one flagged at the default
threshold and fixed by one retry, with no faithful read flagged. Plain word error rate also flagged 4 of the 10
sentences with numbers when the transcript spelled them out ("42" vs "forty two"), so the check now turns digits
into words on both sides, and none trip. How often the real model drifts is not something a stub can tell you.
With a key, `OPENAI_API_KEY=... node scripts/fidelity-live.ts` reads the corpus live and prints the WER per
sentence. It spends real tokens.

## Transcriptions and translations: whisper-1 on gpt-transcribe

Send the request you send today. `model` can be `whisper-1`, `gpt-4o-transcribe` or `gpt-4o-mini-transcribe`
(all mapped to `gpt-transcribe`, override with `SPEECH_BRIDGE_STT_MODEL_MAP`):

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:8080/v1")
with open("talk.mp3", "rb") as f:
    t = client.audio.transcriptions.create(model="whisper-1", file=f, response_format="verbose_json",
                                           timestamp_granularities=["segment", "word"])
print(t.segments[0].start, t.words[0].word, t.words[0].start)
```

### Which route a request takes

- `json` / `text` for a legacy model: one `gpt-transcribe` call with your original file. Nothing is decoded, so it
  works on Workers for any container.
- `verbose_json`, `srt`, `vtt`: the timed path below. This also catches `gpt-transcribe` + `verbose_json`, which
  OpenAI answers with a 400.
- `gpt-transcribe` + `json`, and models the bridge doesn't know (`gpt-4o-transcribe-diarize`, another vendor's
  model behind the same base URL): forwarded unchanged.
- `SPEECH_BRIDGE_ROUTE=upstream-first`: whisper-1 calls go to the real whisper-1 while it still answers, and to
  the bridge once OpenAI says the model is gone.

### How the timed path works

```
POST /v1/audio/transcriptions  (whisper-1 multipart)
  -> validate like whisper-1 (OpenAI error envelope), language -> languages[], temperature accepted and dropped
  -> decode: WAV in pure TypeScript, anything else through ffmpeg (Node), mono 16 kHz
  -> band-pass (200-3800 Hz) energy VAD with an adaptive noise floor -> speech regions
  -> segment planner: split at pauses >= 0.5 s, aim for <= 10 s, hard cap 30 s at the quietest frame
  -> each segment, padded 0.2 s, as a WAV clip to gpt-transcribe (4 at a time, retries on 408/409/429/5xx
     with retry-after; 401, 404 and an exhausted 429 come back to you with OpenAI's body and headers)
  -> segments on the file clock -> verbose_json / srt / vtt
  -> words: estimated from the VAD regions, or CTC-aligned (opt-in, below)
/v1/audio/translations: same segments, then the texts go to a chat model in one strict JSON-schema call per
  40 segments ("exactly N strings"); a wrong count is a 502, never a shifted subtitle
```

### What the fields mean here

The bridge returns whisper-1's shape: `task`, `language`, `duration`, `text`, `segments[]` with `id`, `seek`,
`start`, `end`, `text`, `tokens`, `temperature`, `avg_logprob`, `compression_ratio`, `no_speech_prob`, and
`words[]` with `word`, `start`, `end`. Some of those values can't be the same as whisper's, and none are faked:

| Field | Where it comes from |
|---|---|
| `start`, `end` | The VAD segment edges, not a model |
| `text` | gpt-transcribe on that segment's clip |
| `language` | Your `language` hint, else the majority of gpt-transcribe's `languages[0]` over the segments, as whisper's full lowercase name (`english`) |
| `tokens` | Always `[]`. There are no whisper token ids |
| `temperature` | `0` |
| `avg_logprob` | Mean of gpt-transcribe's `include[]=logprobs` for the segment, `null` if it sent none |
| `compression_ratio` | whisper's own formula (UTF-8 bytes / zlib bytes) on the segment text |
| `no_speech_prob` | Share of quiet VAD frames in the segment. A signal level, not a model probability |
| `words` | Estimated or aligned, and the `x-speech-bridge-word-timing` header says which |

### Word timestamps

Two modes, set with `SPEECH_BRIDGE_WORD_TIMING`:

- **`estimated`** (default, runs everywhere): words are spread over the voiced parts of their segment in
  proportion to their length. No model.
- **`aligned`** (Node with onnxruntime-node): CTC forced alignment. Each segment's audio goes through an int8
  wav2vec2-base-960h model (95 MB, downloaded on first use to `SPEECH_BRIDGE_MODEL_DIR`, sha256-checked), and a
  Viterbi pass in TypeScript finds where each letter of gpt-transcribe's text sits in the audio. A word ends where
  the model's word-separator starts. The model knows English letters only, so other languages and translations
  stay estimated. Digits are spelled out for the aligner ("42" -> FORTY TWO), and words it can't spell at all get
  the gap between their neighbours.

Responses say `x-speech-bridge-word-timing: aligned`, `estimated` or `mixed`. If the runtime or model can't load,
the request still succeeds with estimated words, and the reason goes to the access log.

### Timing accuracy (measured locally, no OpenAI involved)

Test audio comes from [Piper](https://github.com/rhasspy/piper) (`scripts/timing/make_fixtures.py`). The true time
of every word comes from the voice model itself: the VITS duration tensor (frames per phoneme) is exposed as an
extra ONNX output, so the ground truth is what the synthesizer actually did, not a guess.

**Held-out set.** The VAD was developed against one voice (`en_US-ljspeech-medium`) and one set of sentences, so
those numbers flatter it. The table below is a second set that nothing was tuned on: new sentences
(`scripts/timing/heldout.json`, 31 sentences, 321 words, about 150 s, including a 35 s stretch read with only
0.25 s pauses) in two voices the bridge never saw (`en_US-amy-medium`, `en_GB-alan-medium`), clean and with white
noise at 20 and 10 dB SNR. The labels were hashed and frozen before the first run, and these are the first-run
numbers.

It runs end to end (`scripts/timing/e2e.py`): `node src/node.ts` as its own process, the official `openai` Python
SDK as the client with only `base_url` changed, each file sent as WAV and as 64 kbps MP3 (decoded by ffmpeg in the
bridge). The only stand-in is OpenAI: a local "perfect ASR" server finds each clip the bridge uploads inside the
original audio (cross-correlation) and answers with the true punctuated text of the words in it. So recognition
errors are zero by construction, and what's measured is the bridge's own timing. Each value is |bridge - truth|
over all segment edges or all word starts and ends; ranges are over 2 voices x WAV/MP3.

| audio | segments made (sentences) | segment start MAE | segment end MAE | word MAE, aligned | word MAE, estimated |
|---|---|---|---|---|---|
| clean | 29-30 (31) | 13-22 ms (p90 30-44) | 92-147 ms (p90 125-210) | **26-29 ms** (p90 58-62) | 107-116 ms (p90 211-232) |
| SNR 20 dB | 29-30 (31) | 17-28 ms (p90 37-70) | 61-96 ms (p90 95-164) | **26-29 ms** (p90 59-64) | 91-106 ms (p90 196-218) |
| SNR 10 dB | 29 (31) | 31-36 ms (p90 69-93) | 79-114 ms (p90 168-202) | **29-32 ms** (p90 64-66) | 98-124 ms (p90 215-278) |

The srt and vtt cues have the same edges as the verbose_json segments (checked cue by cue), and
`/v1/audio/translations` kept every segment.

What this does and doesn't tell you:

- Synthetic English voices reading clean sentences. Real recordings with music, crosstalk or a noisy room will do
  worse, and I have no number for that.
- Segment ends are the weak edge. On clean audio they run late (on average 92-147 ms after the last word: the
  VAD keeps the voice's decay); at 10 dB SNR they come early (70-100 ms before it). Starts stay tight.
- The 35 s stretch never needed a hard cut at the 30 s cap: the planner split it at the 0.25 s gaps (longest
  segment 6.8 s). A truly pause-free 30 s+ recording would be cut mid-speech, and that case isn't measured.
- Aligned mode costs CPU: 18-23 s per 150 s request on 2 threads (Node 22, shared 4-vCPU box) versus about 3 s
  without it, on top of the gpt-transcribe calls.

**Development set** (`en_US-ljspeech-medium`, 20 sentences, 88 s, in-process with `scripts/timing/measure.ts`;
the VAD rules were fixed while looking at these, so read them as optimistic): segment start 26-48 ms, end
48-50 ms clean / 64-74 ms at 20 dB / 152-162 ms at 10 dB, aligned words 28-32 ms, estimated 94-131 ms.

Reproduce:

```bash
python3 -m venv .venv && .venv/bin/pip install piper-tts onnx onnxruntime numpy
.venv/bin/pip install openai
# held-out set, one directory per voice (Piper voice files from huggingface.co/rhasspy/piper-voices)
.venv/bin/python scripts/timing/make_fixtures.py --voice <dir with en_US-amy-medium.onnx(.json)> --set scripts/timing/heldout.json --out /tmp/heldout/amy
.venv/bin/python scripts/timing/e2e.py --fixtures /tmp/heldout/amy --ffmpeg "$(command -v ffmpeg)" --aligned --mp3 --json amy.json
# development set, in process
.venv/bin/python scripts/timing/make_fixtures.py --voice <dir with en_US-ljspeech-medium.onnx(.json)> --out /tmp/fix
node scripts/timing/measure.ts /tmp/fix --aligned
```

### What does NOT match whisper-1

- **Cost and request count.** One gpt-transcribe call per segment (17-23 for the 88 s fixture), each with 0.2 s
  of padding either side, so you pay for a little more audio than the file has. `json`/`text` stay at one call.
- **Text.** Each segment is transcribed without the others as context, so the wording at a cut can differ from a
  whole-file transcript. Your `prompt` goes with every segment.
- **Segments** are cut at pauses by a VAD, not by whisper's decoder, so they won't line up with what whisper-1
  returned for the same file. Speech with no pause longer than 0.5 s gets a cut at the quietest point before 30 s.
- **Translations** are gpt-transcribe text translated by a chat model (`SPEECH_BRIDGE_TRANSLATE_MODEL`, default
  `gpt-6-luna`), not a speech translation model. OpenAI's own replacement for `/v1/audio/translations` is
  `gpt-realtime-translate` on `/v1/realtime/translations`, a streaming WebSocket that returns no timestamps. The
  bridge doesn't use it yet.
- **Diarization** (`gpt-4o-transcribe-diarize`) is passed through untouched, not bridged.
- **Workers** take WAV only for the timed formats and give estimated words.

### Settings (transcription)

| Variable | Default | |
|---|---|---|
| `SPEECH_BRIDGE_TRANSCRIBE_MODEL` | `gpt-transcribe` | Upstream model for every legacy STT name |
| `SPEECH_BRIDGE_STT_MODEL_MAP` | | e.g. `whisper-1=gpt-transcribe` |
| `SPEECH_BRIDGE_STT_CONCURRENCY` | `4` | Segment uploads in flight |
| `SPEECH_BRIDGE_STT_RETRIES` / `_MAX_BACKOFF_MS` / `_TIMEOUT_MS` | `3` / `20000` / `120000` | Per segment |
| `SPEECH_BRIDGE_STT_LOGPROBS` | `on` | Ask for logprobs to fill `avg_logprob` |
| `SPEECH_BRIDGE_SPLIT_PAUSE_MS` | `500` | Pause that ends a segment |
| `SPEECH_BRIDGE_TARGET_SEGMENT_SEC` / `SPEECH_BRIDGE_MAX_SEGMENT_SEC` | `10` / `30` | Soft and hard segment length |
| `SPEECH_BRIDGE_CLIP_PAD_MS` | `200` | Audio added either side of each clip |
| `SPEECH_BRIDGE_TRANSLATE_MODEL` / `_BATCH` | `gpt-6-luna` / `40` | Chat model for translations |
| `SPEECH_BRIDGE_WORD_TIMING` | `estimated` | `aligned` = CTC aligner (Node + onnxruntime-node) |
| `SPEECH_BRIDGE_MODEL_DIR` | `~/.cache/speech-bridge` | Where the aligner model is kept |
| `SPEECH_BRIDGE_ALIGNER_THREADS` | `2` | ONNX intra-op threads |
| `SPEECH_BRIDGE_ALIGNER_URL` / `_SHA256` | pinned Hugging Face revision | Mirror the model yourself |

## Tests

`npm test` runs 261 vitest tests (Node 22.18+). What they cover:

- the old request contracts, one case per param and error, over plain objects and over HTTP
- a fake Realtime WebSocket server for completed, incomplete, failed, error event, rate limit, closed socket,
  idle timeout, overall timeout, bad frames, handshake 401/429/503 and client abort
- encoder round trips: FLAC decodes bit-exact in ffmpeg, Ogg Opus decodes through libopus with the exact length
  and pitch, mp3 and aac within 2% in ffmpeg, WSOLA keeps pitch at 0.5x to 2.67x and gives the same output (within 1 LSB) for
  any chunk size
- streaming, SSE event shapes, proxying, upstream-first fallback for speech and transcription
- transcription: WAV and ffmpeg decode, VAD edges within 40 ms on synthetic speech, segment planning and the 30 s
  cap, whisper srt/vtt, compression_ratio equal to Python's zlib, retries on 429 with `retry-after`, 401/404
  passthrough, the concurrency limit, silence, a translation reply with the wrong count (502)
- a regression test for the clipy#1006 shape: `verbose_json` + `timestamp_granularities[]` sent to `gpt-transcribe`
  is a 400 from the stub (as documented), and the same request through the bridge is a 200 whisper body
- CTC forced alignment on hand-built emission matrices (exact frames, repeated letters, too-short audio, words the
  vocab can't spell), model download with sha256 check and cache reuse, the aligned/estimated fallbacks
- the Worker build running in workerd (`wrangler dev`) against the fake servers, speech and WAV transcription
- drop-in: the official `openai` npm SDK (7.79.0) and `openai` Python SDK (3.74.1) calling `audio.speech.create`,
  `audio.transcriptions.create` and `audio.translations.create` unchanged, with only the base URL swapped. The
  SDKs parse `verbose_json` into their own `TranscriptionVerbose` / `TranslationVerbose` types and return `srt` /
  `vtt` / `text` as strings.

ffmpeg, the Python SDK and the aligner model are optional: without them those tests are skipped and say why
(`FFMPEG=/path`, `PYTHON=/path`, and `SPEECH_BRIDGE_MODEL_DIR` holding the model). Tests never download anything.

## Licenses

MIT for this code. mp3 encoding uses `mp3.wasm` from the MIT-licensed
[wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders) package, which is LAME, itself LGPL. It is
loaded unmodified as a separate wasm module. Opus uses `opus.wasm` from [@evan/opus](https://github.com/evanwashere/opus)
(MIT), built from libopus (BSD-3-Clause). The optional word aligner runs an int8 ONNX export
([onnx-community/wav2vec2-base-960h-ONNX](https://huggingface.co/onnx-community/wav2vec2-base-960h-ONNX)) of
[facebook/wav2vec2-base-960h](https://huggingface.co/facebook/wav2vec2-base-960h) (Apache-2.0) on
[onnxruntime-node](https://github.com/microsoft/onnxruntime) (MIT). The model is not in this repo; it is downloaded
from that pinned revision on first use and checked against its sha256.
