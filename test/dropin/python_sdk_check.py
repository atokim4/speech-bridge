"""Calls the bridge with the official openai Python SDK, unchanged except base_url. Prints one JSON line."""
import json
import sys

import openai
from openai import OpenAI

base = sys.argv[1]
client = OpenAI(api_key="sk-test-python", base_url=f"{base}/v1", max_retries=0)
out = {"sdk": openai.__version__}

speech = client.audio.speech.create(model="tts-1", voice="alloy", input="Your order has shipped.")
data = speech.read()
out["mp3_bytes"] = len(data)
out["mp3_head"] = data[:3].hex()
out["content_type"] = speech.response.headers.get("content-type")

wav = client.audio.speech.create(model="tts-1-hd", voice="nova", input="Hello.", response_format="wav")
out["wav_riff"] = wav.read()[:4].decode("ascii")
out["wav_voice"] = wav.response.headers.get("x-speech-bridge-voice")

with client.audio.speech.with_streaming_response.create(
    model="gpt-4o-mini-tts", voice="coral", input="Streaming works.", response_format="pcm", instructions="Calm."
) as response:
    out["stream_bytes"] = sum(len(chunk) for chunk in response.iter_bytes())

try:
    client.audio.speech.create(model="tts-1", voice="alloy", input="x", speed=9)
except openai.BadRequestError as error:
    out["bad_request"] = {"status": error.status_code, "param": error.body.get("param") if isinstance(error.body, dict) else None}

print(json.dumps(out))
