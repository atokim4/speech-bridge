# speech-bridge

On **January 6, 2027** OpenAI shuts down `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts` (every snapshot). The named
replacement, `gpt-realtime-2.1-mini`, only runs on the Realtime API, and OpenAI's TTS guide says it "isn't a
supported model for `/v1/audio/speech`". So every app that calls `audio.speech.create` has to be rewritten to a
WebSocket session, or it stops talking.

speech-bridge is a small server that keeps the old endpoint alive. It answers `POST /v1/audio/speech` with the old
request and response contract, runs each call as a Realtime session on `gpt-realtime-2.1-mini`, and encodes the
PCM it gets back into the format you asked for. Your app changes one setting:

```bash
OPENAI_BASE_URL=http://localhost:8080/v1   # was https://api.openai.com/v1
```

Sources: [OpenAI deprecations](https://platform.openai.com/docs/deprecations) and the
[text-to-speech guide](https://developers.openai.com/api/docs/guides/text-to-speech) (both re-read 2026-12-19).
The openai SDKs say the same thing in the `model` docstring of `SpeechCreateParams`.

## Run it

Docker (builds straight from this repo):

```bash
docker build -t speech-bridge https://github.com/atokim4/speech-bridge.git && docker run -p 8080:8080 speech-bridge
```

Node 22.18 or newer runs the TypeScript directly, no build step:

```bash
npm ci --omit=dev && node src/node.ts
```

Cloudflare Worker (same handler, outbound WebSocket through `fetch()`):

```bash
npm ci && npx wrangler deploy
```

There is no API key to configure. The caller's `Authorization` header (plus `OpenAI-Organization` and
`OpenAI-Project`) is forwarded to the Realtime handshake and nothing is stored. The access log has one JSON line
per request with model, voice, format, input length, status and timing. It never logs the input text or the key.

Every other `/v1/*` path is proxied to `api.openai.com` as is (bodies and SSE streams pass through), so the bridge
can be your whole `base_url`. Set `SPEECH_BRIDGE_OTHER_PATHS=redirect` for a 307 instead, or `off` for a 404.

### Before Jan 6: route upstream-first

With `SPEECH_BRIDGE_ROUTE=upstream-first` the bridge sends each speech call to the real endpoint first and only
switches to Realtime when OpenAI answers that the model is gone (404 `model_not_found`, 410, or a 400 about
`model`). You can deploy it today with zero change in audio, and it moves over by itself on the day. A 401 or any
other error comes back unchanged.

## What is the same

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

## What does NOT match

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
- **aac.** No permissively licensed AAC encoder runs as wasm, so the default build answers `aac` with a 400 that
  says so. `docker build --build-arg WITH_FFMPEG=1` adds ffmpeg and AAC (ADTS). ADTS has no gapless info, so
  AAC files run about 70 ms long.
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

## Settings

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
| `SPEECH_BRIDGE_FFMPEG` | | Path to ffmpeg, enables `aac` (Node only) |
| `SPEECH_BRIDGE_ACCESS_LOG` | `on` | |

A malformed setting stops the server at start with a message that names it.

## How it works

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

## Numbers (stub only)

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

## Tests

`npm test` runs 216 vitest tests (Node 22.18+). What they cover:

- the old request contract, one case per param and error, over plain objects and over HTTP
- a fake Realtime WebSocket server for completed, incomplete, failed, error event, rate limit, closed socket,
  idle timeout, overall timeout, bad frames, handshake 401/429/503 and client abort
- encoder round trips: FLAC decodes bit-exact in ffmpeg, Ogg Opus decodes through libopus with the exact length
  and pitch, mp3 and aac within 2% in ffmpeg, WSOLA keeps pitch at 0.5x to 2.67x and gives the same output (within 1 LSB) for
  any chunk size
- streaming, SSE event shapes, proxying, upstream-first fallback
- the Worker build running in workerd (`wrangler dev`) against the fake server
- drop-in: the official `openai` npm SDK and `openai` Python SDK calling `audio.speech.create` unchanged, with
  only the base URL swapped

ffmpeg and the Python SDK are optional: without them those tests are skipped and say why (`FFMPEG=/path` and
`PYTHON=/path` point at specific ones). CI installs both, and also builds the Docker image and smoke-tests it.

## Licenses

MIT for this code. mp3 encoding uses `mp3.wasm` from the MIT-licensed
[wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders) package, which is LAME, itself LGPL. It is
loaded unmodified as a separate wasm module. Opus uses `opus.wasm` from [@evan/opus](https://github.com/evanwashere/opus)
(MIT), built from libopus (BSD-3-Clause).
